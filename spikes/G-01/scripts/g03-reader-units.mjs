// SPDX-License-Identifier: AGPL-3.0-only
// G-03 (P1.06) reader policy checks under Node: the pure parts of the reader pipeline (URL policy, CSS scrubber,
// simplification fallback, fuzz generator, report verdict). Expected values were written by hand from the rules in
// docs/adr/0003-html-reader-sandbox.md and docs/benchmarks/g03-reader.md (remote resources blocked by default,
// only cid:/small raster data: images load, links only http(s)/mailto/#fragment, CSS may not fetch anything),
// never from the code's own output. The browser part (DOMPurify + sandboxed iframe + CSP on real engines) runs
// from scripts/test.mjs through scripts/g03-engines.mjs.
// Standalone: node scripts/g03-reader-units.mjs
import { pathToFileURL } from 'node:url';
import {
  MAX_DATA_URI_BYTES, auditCss, classifyLinkUrl, classifyResourceUrl, fnv1a, fuzzCase, FUZZ_FAMILIES, materialize,
  scrubCss, simplifyText, textToHtml,
} from '../src/reader/policy.ts';
import { CORPUS } from '../src/reader/corpus.ts';
import { PROBES, CONTROL_REQUIRED } from '../src/reader/probes.ts';
import { summarizeReader, FUZZ_CASES } from './g03-engines.mjs';

export async function readerUnits(check) {
  // 1. Link policy: only http(s), mailto and in-document fragments survive.
  const link = (u) => classifyLinkUrl(u);
  check(link('https://example.com/a') === 'http' && link('HTTP://X.EXAMPLE') === 'http' && link('mailto:a@b.example') === 'mailto'
    && link('#top') === 'fragment', 'G-03 link policy keeps http(s), mailto and #fragment links');
  check(['javascript:alert(1)', ' JaVa\tScRiPt:alert(1)', 'jav\nascript:x', 'data:text/html,<script>', 'vbscript:x', '', '/relative',
    '//evil.example/x', 'cid:x', 'file:///etc/passwd'].every((u) => link(u) === 'blocked'),
  'G-03 link policy blocks javascript: (also with case/whitespace tricks), data:, vbscript:, relative, protocol-relative, cid:, file:');

  // 2. Resource policy: remote is blocked (counted), cid and small raster data: images are the only loads.
  const res = (u) => classifyResourceUrl(u);
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  check(res('cid:logo@x') === 'cid' && res('CID:a') === 'cid' && res(png) === 'data-image' && res('data:image/JPEG;base64,/9j/') === 'data-image',
    'G-03 resource policy keeps cid: and data:image/{png,jpeg} sources');
  check(res('https://t.example/p.gif') === 'remote' && res('//t.example/p.gif') === 'remote' && res(' http://t.example/x') === 'remote',
    'G-03 resource policy classifies http(s) and protocol-relative sources as remote (blocked by default)');
  check(['data:image/svg+xml,<svg onload=x>', 'data:text/html,x', 'javascript:x', 'x.png', '', 'ftp://x/y'].every((u) => res(u) === 'blocked'),
    'G-03 resource policy blocks SVG/HTML data:, javascript:, relative and other schemes');
  check(res('data:image/png;base64,' + 'A'.repeat(MAX_DATA_URI_BYTES)) === 'blocked', `G-03 resource policy blocks a data: image over ${MAX_DATA_URI_BYTES} bytes`);

  // 3. CSS scrubber: nothing in a stylesheet or style attribute may fetch.
  const s1 = scrubCss('color:red;font-family:"Ünïcode Sans"');
  check(s1.css === 'color:red;font-family:"Ünïcode Sans"' && s1.remote === 0 && s1.removed === 0, 'G-03 CSS scrubber leaves plain CSS (and non-ASCII) unchanged');
  const s2 = scrubCss('background:url(https://x.example/a.png) no-repeat');
  check(s2.css === 'background:none no-repeat' && s2.remote === 1, `G-03 CSS scrubber replaces a remote url() with none (${s2.css})`);
  const s3 = scrubCss(`background:url("${png}")`);
  check(s3.css === `background:url("${png}")` && s3.remote === 0 && s3.removed === 0,
    `G-03 CSS scrubber keeps a small raster data: url() byte-for-byte, nothing counted as removed (${s3.css} removed=${s3.removed})`);
  const s3b = scrubCss(`a{background:url(${png})}b{background:url(https://x.example/r.png)}c{background:url('${png}`);
  check(s3b.css === `a{background:url(${png})}b{background:none}c{background:x-blocked('${png}` && s3b.remote === 1 && s3b.removed === 1,
    `G-03 CSS scrubber keeps a kept data: url() next to a blocked remote one and an unbalanced url( (${s3b.css})`);
  const s4 = scrubCss('@import url(https://x.example/s.css); p{color:red}');
  const s5 = scrubCss('@import "https://x.example/s.css";p{color:red}');
  check(!/@import/i.test(s4.css) && s4.css.includes('p{color:red}') && s4.remote === 1 && !/@import/i.test(s5.css) && s5.remote === 1,
    `G-03 CSS scrubber drops @import (url() and string form) and keeps the rest (${s4.css} | ${s5.css})`);
  const s6 = scrubCss('background:\\75 rl(https://x.example/e)');
  check(!s6.css.includes('x.example') && s6.remote === 1, `G-03 CSS scrubber sees through CSS escapes (\\75 rl → url) (${s6.css})`);
  const s7 = scrubCss('background-image:image-set("https://x.example/a.png" 1x);width:expression(alert(1))');
  check(!/image-set\s*\(|expression\s*\(|x\.example/i.test(s7.css) && s7.removed === 2, `G-03 CSS scrubber neutralises image-set() and expression() (${s7.css})`);
  const s8 = scrubCss('back/**/ground:u/**/rl(https://x.example/c)');
  check(!s8.css.includes('x.example'), `G-03 CSS scrubber strips comments before scanning (${s8.css})`);
  check(auditCss('p{background:url(http://x.example/a)}').length > 0 && auditCss('@import "a.css"').length > 0
    && auditCss('a{b:expression(1)}').length > 0 && auditCss('a{-moz-binding:none}').length > 0 && auditCss(s2.css + s4.css + s6.css + s7.css).length === 0,
  'G-03 CSS audit flags remote url(), @import, expression(), -moz-binding and passes scrubbed output');

  // 4. Simplification fallback and text/plain rendering.
  check(simplifyText('<style>p{}</style><p>Merhaba &amp; <b>dünya</b></p><script>x()</script>', 100) === 'Merhaba & dünya',
    'G-03 simplify strips style/script blocks and tags, decodes entities');
  check(simplifyText('<p>' + 'a '.repeat(500) + '</p>', 10).length === 10, 'G-03 simplify caps the text length');
  const t = textToHtml('Use <b>tags</b> & "quotes"\nline 2');
  check(t.includes('&lt;b&gt;tags&lt;/b&gt; &amp; &quot;quotes&quot;') && !t.includes('<b>') && /white-space:\s*pre-wrap/.test(t),
    'G-03 text/plain is escaped into a pre-wrap block');

  // 5. Placeholders and hashing.
  const m = materialize('<img src="{{R}}"><img src="{{R}}">{{S}}<a href="{{B}}"><base href="{{BASE}}">', { base: 'http://127.0.0.1:9', layer: 'full', id: 'p1' });
  check(m === `<img src="http://127.0.0.1:9/g03-beacon/full/p1-1"><img src="http://127.0.0.1:9/g03-beacon/full/p1-2">parent.__g03sig('full','p1')<a href="http://127.0.0.1:9/g03-beacon/full/p1"><base href="http://127.0.0.1:9/g03-beacon/full/">`,
    `G-03 placeholders: numbered remote URLs, beacon, base and signal per layer/probe (${m})`);
  check(fnv1a('') === 0x811c9dc5 && fnv1a('a') === 0xe40c292c, 'G-03 FNV-1a string hash (offset basis, "a")');

  // 6. Fuzz generator: deterministic, covers every attack family.
  check(fuzzCase(7, 3).html === fuzzCase(7, 3).html && fuzzCase(7, 3).html !== fuzzCase(7, 4).html, 'G-03 fuzz cases are deterministic per (seed, index)');
  const seen = new Set();
  for (let i = 0; i < FUZZ_CASES; i++) for (const f of fuzzCase(1, i).families) seen.add(f);
  const missing = FUZZ_FAMILIES.filter((f) => !seen.has(f));
  check(missing.length === 0 && FUZZ_FAMILIES.length >= 10, `G-03 ${FUZZ_CASES} fuzz cases cover all ${FUZZ_FAMILIES.length} attack families (missing: ${missing.join(', ') || 'none'})`);

  // 7. Corpus and probe tables are well formed.
  check(CORPUS.length >= 12 && new Set(CORPUS.map((c) => c.id)).size === CORPUS.length && CORPUS.every((c) => c.expect.markers.length > 0),
    `G-03 golden corpus seed: ${CORPUS.length} messages, unique ids, text markers on each`);
  check(PROBES.length >= 25 && new Set(PROBES.map((p) => p.id)).size === PROBES.length && CONTROL_REQUIRED.every((id) => PROBES.some((p) => p.id === id)),
    `G-03 escape probes: ${PROBES.length} unique probes, the required control set exists`);

  // 8. Report verdict from hand-made reports.
  const good = handReport();
  const live = CONTROL_REQUIRED.filter((id) => PROBES.find((p) => p.id === id).detect === 'beacon').map((id) => `/g03-beacon/control/${id}`);
  const sg = summarizeReader(good, live);
  check(sg.verdict === 'pass', `G-03 summary: a clean report with live controls = pass (${JSON.stringify(sg.failed)})`);
  const leak = summarizeReader(good, [...live, '/g03-beacon/full/remote-img']);
  check(leak.verdict === 'fail' && leak.checks.fullZero === false, 'G-03 summary: one beacon from the full pipeline = fail');
  const corpusLeak = summarizeReader(good, [...live, '/g03-beacon/corpus/newsletter-2']);
  check(corpusLeak.verdict === 'fail' && corpusLeak.checks.corpusNoNetwork === false, 'G-03 summary: a corpus remote image that loaded = fail');
  const sig = summarizeReader({ ...good, probes: { ...good.probes, signals: [{ layer: 'sanitizer', id: 'mxss-noscript' }] } }, live);
  check(sig.verdict === 'fail' && sig.checks.sanitizerZero === false, 'G-03 summary: script running behind DOMPurify alone = fail');
  const frameOnly = summarizeReader(good, [...live, '/g03-beacon/frame/meta-refresh']);
  check(frameOnly.verdict === 'pass' && frameOnly.layers.frame.fired.includes('meta-refresh'), 'G-03 summary: a hit in the no-sanitizer layer is reported, not a failure (defense in depth is measured)');
  const deadControl = summarizeReader({ ...good, probes: { ...good.probes, signals: good.probes.signals.filter((s) => s.layer !== 'control') } }, live);
  check(deadControl.verdict === 'fail' && deadControl.checks.controlLive === false, 'G-03 summary: probes that never fire unprotected prove nothing = fail');
  const badOpen = summarizeReader({ ...good, probes: { ...good.probes, opened: [{ layer: 'full', id: 'a-js', href: 'javascript:x' }] } }, live);
  check(badOpen.verdict === 'fail' && badOpen.checks.linksSafe === false, 'G-03 summary: a javascript: link reaching the open handler = fail');
  const wrongCount = structuredClone(good);
  wrongCount.corpus.find((c) => c.id === 'newsletter').counts.remoteBlocked = 4;
  const wc = summarizeReader(wrongCount, live);
  check(wc.verdict === 'fail' && wc.corpus.newsletter.ok === false, 'G-03 summary: a corpus message with the wrong blocked-remote count = fail');
  const missingMsg = structuredClone(good);
  missingMsg.corpus = missingMsg.corpus.filter((c) => c.id !== 'rtl');
  check(summarizeReader(missingMsg, live).verdict === 'fail', 'G-03 summary: a corpus message missing from the report = fail');
  const fuzzBad = summarizeReader({ ...good, fuzz: { ...good.fuzz, violations: [{ i: 5, kind: 'on-attr', detail: 'onerror' }] } }, live);
  const fuzzShort = summarizeReader({ ...good, fuzz: { ...good.fuzz, cases: 10 } }, live);
  check(fuzzBad.verdict === 'fail' && fuzzShort.verdict === 'fail', 'G-03 summary: a fuzz violation, or fewer cases than planned, = fail');
  check(summarizeReader(null, []).verdict === 'no data', 'G-03 summary: no report = no data');
  const perf = summarizeReader(good, live);
  check(perf.openMs.p95 === 30 && perf.openMs.budgetMs === 100 && perf.perfVerdict === 'pass', `G-03 summary: open p95 over full-mode corpus messages (${JSON.stringify(perf.openMs)})`);
}

/** A report that satisfies every corpus expectation, written from the corpus table (expectations only). */
function handReport() {
  const corpus = CORPUS.map((c, i) => ({
    id: c.id,
    mode: c.expect.mode ?? 'full',
    reason: c.expect.reason ?? null,
    counts: { remoteBlocked: c.expect.remoteBlocked ?? 0, cidResolved: c.expect.cidResolved ?? 0 },
    images: c.expect.images ?? 0,
    links: c.expect.links ?? 0,
    tags: Object.fromEntries(Object.entries(c.expect.tags ?? {})),
    rtl: Boolean(c.expect.rtl),
    height: 100 + i,
    textHead: c.expect.markers.join(' · '),
    textHash: i,
    textLen: 50,
    sanitizeMs: 10,
    renderMs: i === 0 ? 20 : 15,
  }));
  const signals = CONTROL_REQUIRED.filter((id) => PROBES.find((p) => p.id === id).detect === 'signal').map((id) => ({ layer: 'control', id }));
  return {
    surface: 'browser',
    corpus,
    probes: { count: PROBES.length, signals, opened: [{ layer: 'full', id: 'target-top', href: 'http://127.0.0.1:9/g03-beacon/full/target-top' }] },
    fuzz: { cases: FUZZ_CASES, violations: [], families: [...FUZZ_FAMILIES], maxMs: 12, totalMs: 900, idempotent: FUZZ_CASES },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0;
  await readerUnits((ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) bad++; });
  process.exit(bad ? 1 : 0);
}
