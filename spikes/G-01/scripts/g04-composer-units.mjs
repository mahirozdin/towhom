// SPDX-License-Identifier: AGPL-3.0-only
// G-04 (P1.07) composer checks under Node: the pure parts of the bake-off (outgoing-HTML policy, fixtures, latency
// statistics, the verdict logic) and the dependency review of both candidates (pinned versions, license of every
// package they pull in, from package-lock.json). Expected values were written by hand from docs/adr/0004 and
// docs/benchmarks/performance-budget.md (typing ≤ 30 ms, sanitized paste, cid: inline images, links only
// http(s)/mailto/#) and docs/self-hosting/licensing.md (permissive / weak-copyleft only), never from the code's output.
// The browser part runs from scripts/test.mjs through scripts/g04-engines.mjs. Standalone: node scripts/g04-composer-units.mjs
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  IME_CASES, LIBS, MAX_INLINE_IMAGE_BYTES, PASTES, PNG_1X1, SCENARIOS, THREAD, TYPED, TYPING_BUDGET_MS, VERSIONS,
  classifyHref, classifyImageSrc, latencyStats, makeQuotedThread, rank,
} from '../src/composer/policy.ts';
import { RTL_EXPECTED, SELECTED, parseBeacon, summarizeCdp, summarizeComposer, summarizeLib } from './g04-engines.mjs';

/** Licenses the dependency policy allows without an ADR (docs/self-hosting/licensing.md#dependency-policy). */
export const ALLOWED_LICENSES = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'MPL-2.0']);
/** Direct packages of each candidate as wired in src/composer/. */
export const ROOTS = {
  tiptap: ['@tiptap/core', '@tiptap/pm', '@tiptap/starter-kit', '@tiptap/extension-image'],
  lexical: ['lexical', '@lexical/rich-text', '@lexical/list', '@lexical/link', '@lexical/history', '@lexical/html', '@lexical/clipboard',
    '@lexical/utils', '@lexical/selection'],
};

/** Every package a root set pulls in (runtime dependencies + required peers), resolved from package-lock.json.
 *  Optional peers (Lexical's `typescript`, only for its type definitions) are not shipped and are skipped. */
export function closure(lock, roots) {
  const pk = lock.packages;
  const seen = new Map();
  const stack = [...roots];
  while (stack.length) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    const meta = pk[`node_modules/${name}`];
    if (!meta) { seen.set(name, { license: 'MISSING' }); continue; }
    seen.set(name, { version: meta.version, license: meta.license ?? 'UNKNOWN' });
    const peers = Object.keys(meta.peerDependencies ?? {}).filter((d) => !meta.peerDependenciesMeta?.[d]?.optional);
    for (const d of [...Object.keys(meta.dependencies ?? {}), ...peers]) stack.push(d);
  }
  return seen;
}

const lib = (over = {}) => ({
  lib: 'tiptap', version: '3.34.0', errors: [],
  paste: [...PASTES.map((p) => p.id), 'large'].flatMap((id) => ['raw', 'hygiene'].map((mode) => ({
    id, mode, ms: 12, missing: [], formatMissing: [],
    exported: { violations: [], residue: { style: 0, class: 0, attrs: 0, tags: 0 }, residueNames: [], images: 0, cidImages: id === 'dataImage' ? 1 : 0, links: 0, dir: { rtl: 0, auto: 0 } },
    live: { violations: [], residue: { style: 0, class: 0, attrs: 0, tags: 0 }, residueNames: [], images: 0, cidImages: 0, links: 0, dir: { rtl: 0, auto: 0 } },
    inlineParts: id === 'dataImage' ? 1 : 0,
  }))),
  rtl: { computed: ['ltr', 'rtl', 'rtl', 'ltr'], exportedDirs: ['auto', 'rtl', 'auto', 'auto'], typedDir: 'rtl', typedOk: true },
  cid: { shown: true, exportedCid: true, exportedData: false, afterTypingCid: true, undoRemovedTyping: true, afterUndoCid: true },
  typing: Object.fromEntries(SCENARIOS.map((s) => [s, { setupMs: 5, typedOk: true, historyKept: true, stats: { n: [...TYPED].length, median: 4, p95: 8, max: 9 } }])),
  ...over,
});

export async function composerUnits(check) {
  // 1. Outgoing links: http(s), mailto, #fragment only.
  check(['https://example.org/a', 'HTTP://X.EXAMPLE', 'mailto:a@b.example', '#top'].every((u) => classifyHref(u) === 'ok'),
    'G-04 link policy keeps http(s), mailto and #fragment links');
  check(['javascript:alert(1)', ' jav\tascript:x', 'data:text/html,x', 'vbscript:x', '', '/relative', 'cid:x', 'https://', 'about:blank', null].every((u) => classifyHref(u) === 'blocked'),
    'G-04 link policy blocks javascript: (also whitespace-obfuscated), data:, vbscript:, empty, relative, cid:, a bare "https://", about:blank');

  // 2. Image sources: cid: is what a draft sends; pasted raster data: is converted; remote is never fetched.
  check(classifyImageSrc('cid:logo-1@towhom.example') === 'cid' && classifyImageSrc(PNG_1X1) === 'data' && classifyImageSrc('data:image/jpeg;base64,AAAA') === 'data',
    'G-04 image policy: cid: and small raster data: images');
  check(classifyImageSrc('https://t.example/p.gif') === 'remote' && classifyImageSrc('//t.example/p') === 'remote'
    && ['x', '', 'data:image/svg+xml;base64,AAAA', 'javascript:x', 'cid:'].every((u) => classifyImageSrc(u) === 'blocked')
    && classifyImageSrc('data:image/png;base64,' + 'A'.repeat(MAX_INLINE_IMAGE_BYTES)) === 'blocked',
  'G-04 image policy: remote classified, relative/SVG/javascript:/empty cid/oversized data: blocked');

  // 3. Fixtures: the quoted thread is deterministic, balanced and as large as stated.
  const t = makeQuotedThread(3, 2);
  check(t.paragraphs === 9 && t.blockquotes === 3 && t.marker === 'q2p1' && t.html.split('<blockquote>').length - 1 === 3
    && t.html.split('</blockquote>').length - 1 === 3 && t.html === makeQuotedThread(3, 2).html && t.html !== makeQuotedThread(3, 2, 1).html,
  `G-04 quoted thread fixture: 3 messages × 2 paragraphs = 9 paragraphs (with attribution lines), 3 balanced blockquotes, deterministic per seed`);
  const big = makeQuotedThread(THREAD.messages, THREAD.paragraphs);
  check(big.bytes >= 750_000 && big.paragraphs === THREAD.messages * (THREAD.paragraphs + 1),
    `G-04 typing fixture is a very large quoted history: ${THREAD.messages} messages, ${big.paragraphs} paragraphs, ${big.bytes} bytes (≥ 750 KB)`);
  check(IME_CASES.length === 4 && IME_CASES.every((c) => c.steps.some((s) => 'compose' in s)) && PASTES.length === 6,
    'G-04 fixtures: 4 IME cases (ja, ko, zh, cancel), 6 paste payloads');

  // 4. Latency statistics (nearest rank).
  const st = latencyStats([5, 1, 3, 2, 4]);
  check(st.n === 5 && st.median === 3 && st.p95 === 5 && st.max === 5 && rank([], 50) === null, 'G-04 latency stats: median 3, p95 5, max 5 of [5,1,3,2,4]');
  check(TYPING_BUDGET_MS === 30, 'G-04 typing budget is 30 ms (performance budget)');

  // 5. Verdict logic: a good report passes; each single defect fails exactly its check.
  const good = summarizeLib(lib(), [], []);
  check(good.verdict === 'pass' && good.perfVerdict === 'pass', `G-04 verdict: a clean library report passes (${good.failed.join(', ')})`);
  const fails = (over, beacons, signals, key) => { const s = summarizeLib(lib(over), beacons, signals); return s.verdict === 'fail' && s.failed.includes(key); };
  const hygBad = lib().paste.map((p) => (p.mode === 'hygiene' && p.id === 'hostile' ? { ...p, exported: { ...p.exported, violations: ['attr:onerror'] } } : p));
  const hygStyle = lib().paste.map((p) => (p.mode === 'hygiene' && p.id === 'word' ? { ...p, exported: { ...p.exported, residue: { ...p.exported.residue, style: 1 } } } : p));
  const hygFmt = lib().paste.map((p) => (p.mode === 'hygiene' && p.id === 'gdocs' ? { ...p, formatMissing: ['italic:italic body'] } : p));
  check(fails({ paste: hygBad }, [], [], 'pasteHygieneClean') && fails({ paste: hygStyle }, [], [], 'pasteHygieneClean') && fails({ paste: hygFmt }, [], [], 'pasteHygieneClean'),
    'G-04 verdict: a handler attribute, pasted CSS or lost formatting after the paste policy fails pasteHygieneClean');
  check(fails({}, ['/g04-beacon/tiptap/hygiene/tracking/pixel'], [], 'pasteNoRequest') && summarizeLib(lib(), ['/g04-beacon/lexical/hygiene/tracking/pixel'], []).verdict === 'pass'
    && summarizeLib(lib(), ['/g04-beacon/tiptap/raw/tracking/pixel'], []).verdict === 'pass',
  'G-04 verdict: a remote request after the paste policy fails (per library); a raw-mode request is a finding, not a failure');
  check(fails({}, [], ['tiptap/raw/hostile'], 'pasteNoHandler'), 'G-04 verdict: a pasted handler that runs (even in raw mode) fails');
  check(fails({ rtl: { ...lib().rtl, exportedDirs: [null, 'rtl', null, null] } }, [], [], 'rtlExported')
    && fails({ rtl: { ...lib().rtl, typedDir: 'ltr' } }, [], [], 'rtlTyped') && fails({ rtl: { ...lib().rtl, computed: ['ltr', 'ltr', 'rtl', 'ltr'] } }, [], [], 'rtlRendered'),
  'G-04 verdict: RTL lost in outgoing HTML, an Arabic paragraph typed LTR, or a wrong computed direction fails');
  check(fails({ cid: { ...lib().cid, exportedData: true } }, [], [], 'cidSent') && fails({ cid: { ...lib().cid, afterUndoCid: false } }, [], [], 'cidEditUndo'),
    'G-04 verdict: a resolved data: image in outgoing HTML, or a cid: image lost by undo, fails');
  const slow = lib({ typing: { ...lib().typing, quotedOutside: { ...lib().typing.quotedOutside, stats: { n: 35, median: 20, p95: 31, max: 40 } } } });
  check(summarizeLib(slow, [], []).perfVerdict === 'fail' && fails({ typing: { ...lib().typing, blank: { ...lib().typing.blank, typedOk: false } } }, [], [], 'typingCorrect'),
    'G-04 verdict: quoted-outside p95 31 ms is over the 30 ms budget; text not typed as sent fails');
  const rep = { libs: [lib(), lib({ lib: 'lexical', rtl: { ...lib().rtl, exportedDirs: [null, 'rtl', null, null] } })], signals: [], thread: {}, totalMs: 1 };
  const sc = summarizeComposer(rep, []);
  check(sc.verdict === (sc.libs[SELECTED].verdict === 'pass' ? 'pass' : 'fail') && sc.libs.lexical.verdict === 'fail' && sc.libs.tiptap.verdict === 'pass',
    `G-04 engine verdict follows the selected library (${SELECTED}); the other is reported`);
  check(parseBeacon('/g04-beacon/lexical/raw/tracking/pixel')?.mode === 'raw' && parseBeacon('/g03-beacon/full/x') === null, 'G-04 beacon paths parse');
  const cdpOk = { userAgent: 'x', libs: Object.fromEntries(LIBS.map((l) => [l, {
    ime: Object.fromEntries(IME_CASES.map((c) => [c.id, { text: c.expect }])),
    typing: Object.fromEntries(SCENARIOS.map((s) => [s, { typedOk: true, stats: { n: [...TYPED].length, median: 3, p95: 9, max: 10 } }])),
  }])) };
  const cdpBad = structuredClone(cdpOk);
  cdpBad.libs[SELECTED].ime['ja-kana-kanji'].text = 'Merhaba dünyaにほん日本語';
  check(summarizeCdp(cdpOk).verdict === 'pass' && summarizeCdp(cdpBad).verdict === 'fail' && summarizeCdp(cdpBad).libs[SELECTED].failed.includes('ime:ja-kana-kanji'),
    'G-04 CDP verdict: IME text must equal the committed text exactly (a leftover composition string fails)');
  check(JSON.stringify(RTL_EXPECTED) === '["ltr","rtl","rtl","ltr"]', 'G-04 RTL expectation: Arabic (dir=rtl) and Hebrew (no dir) paragraphs render RTL, the Latin-first mixed line LTR');

  // 6. Dependency review: pinned versions, every package of both candidates under an allowed license.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  check(ROOTS.tiptap.every((n) => pkg.dependencies[n] === VERSIONS.tiptap) && ROOTS.lexical.every((n) => pkg.dependencies[n] === VERSIONS.lexical),
    `G-04 candidates pinned exactly: TipTap ${VERSIONS.tiptap}, Lexical ${VERSIONS.lexical}`);
  for (const l of LIBS) {
    const deps = closure(lock, ROOTS[l]);
    const bad = [...deps].filter(([, m]) => !ALLOWED_LICENSES.has(m.license)).map(([n, m]) => `${n} ${m.license}`);
    check(bad.length === 0, `G-04 license review ${l}: ${deps.size} packages, all permissive (${bad.join(', ') || [...new Set([...deps.values()].map((m) => m.license))].join('/')})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0;
  await composerUnits((ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) bad++; });
  process.exit(bad ? 1 : 0);
}
