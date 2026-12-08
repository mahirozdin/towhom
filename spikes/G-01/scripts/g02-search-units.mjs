// SPDX-License-Identifier: AGPL-3.0-only
// G-02 (P1.05) acceptance checks under Node (official sqlite-wasm build, in-memory DB, Node WebCrypto):
//   1. tokenizer bake-off on a hand-written Turkish / English / CJK corpus — every candidate is run on the
//      same queries; the expected hit sets below were written by hand from the rule "case-insensitive
//      (Turkish dotted and dotless i are one letter), Latin diacritics ignored, CJK matched as substrings,
//      kana voicing marks kept", never from a tokenizer's own output;
//   2. the encrypted store: AES-GCM rows + keyed-hash (HMAC) FTS tokens in a contentless FTS5 table — same
//      hits as the plain index, no plaintext word in the database file, wrong key finds and decrypts nothing.
// Standalone: node scripts/g02-search-units.mjs   (scripts/test.mjs runs it as part of K1)
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { pathToFileURL } from 'node:url';
import { foldText, ftsQuery, indexText, tokens } from '../src/store/searchText.ts';
import {
  SECURE_SCHEMA_SQL, decryptRow, encryptRow, generateKeys, makeTokenHasher, secureListPage, secureSearch, seedSecure,
} from '../src/store/secureStore.ts';
import { makeRows } from '../src/rows.ts';

/** Hand-written corpus: [id, sender, subject, body]. */
export const CORPUS = [
  [1, 'Ayşe Yılmaz', 'Toplantı notları', 'KIRMIZI dosya masada'],
  [2, 'Ofis', 'İstanbul ofisi açılış', 'Yeni ofis Kadıköy'],
  [3, 'Transfer', 'ISTANBUL HAVALİMANI transfer', 'Saat 09:00'],
  [4, 'Şirket', 'Çiçek siparişi', 'Şirket adına çiçek gönderildi'],
  [5, 'Muhasebe', 'Ödeme hatırlatma', 'Doğum günü hediyesi ödemesi'],
  [6, '田中', '東京都での会議の議事録', '議事録を添付します'],
  [7, '王', '北京大学 合作', '合作协议草案'],
  [8, '김민수', '서울 회의 일정', '다음 주 회의'],
  [9, 'ACME Billing', 'Invoice from ACME', 'Your invoice is attached'],
  [10, 'Destek', 'Sık sorulan sorular', 'Yardım merkezi'],
  [11, 'Ev', 'ILIK su', 'Banyo tesisatı'],
  [12, 'BT', 'e-posta adresi değişti', 'Yeni adres aktif'],
  [13, '佐藤', 'ガイド', '旅行ガイドの資料'],
];

/** Query → ids that must match (hand-derived from the rule in the header). */
export const CASES = [
  ['kırmızı', [1]], ['kirmizi', [1]], ['KIRMIZI', [1]], ['Kırmızı', [1]],
  ['istanbul', [2, 3]], ['İSTANBUL', [2, 3]], ['ıstanbul', [2, 3]], ['Istanbul', [2, 3]],
  ['şirket', [4]], ['sirket', [4]], ['ŞİRKET', [4]], ['cicek', [4]], ['ÇİÇEK', [4]],
  ['ödeme', [5]], ['odeme', [5]], ['dogum', [5]], ['DOĞUM', [5]],
  ['sık', [10]], ['sik', [10]], ['SIK', [10]], ['ılık', [11]], ['ilik', [11]],
  ['toplantı notları', [1]], ['toplanti notlari', [1]], ['kadıköy', [2]], ['havalimani', [3]],
  ['e-posta', [12]], ['posta', [12]], ['invoice acme', [9]], ['INVOICE', [9]], ['acme', [9]],
  ['東京', [6]], ['議事録', [6]], ['会議', [6]], ['京', [6, 7]], ['北京', [7]], ['合作', [7]], ['协议', [7]],
  ['서울', [8]], ['회의', [8]], ['ガイド', [13]], ['カイド', []], ['旅行', [13]],
  ['zzz', []],
];

/** Tokenizer candidates. `fold: true` = text is pre-tokenized in JS (searchText.ts) before FTS5 sees it. */
export const CANDIDATES = {
  'unicode61': { tokenize: 'unicode61', fold: false },
  'unicode61 remove_diacritics 2 (P1.04)': { tokenize: 'unicode61 remove_diacritics 2', fold: false },
  'trigram remove_diacritics 1': { tokenize: 'trigram remove_diacritics 1', fold: false },
  'app fold + unicode61 (chosen)': { tokenize: 'unicode61 remove_diacritics 0', fold: true },
};

const quoteTerms = (q) => q.normalize('NFC').split(/\s+/u).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');

function runCandidate(sqlite3, { tokenize, fold }) {
  const db = new sqlite3.oo1.DB(':memory:');
  db.exec(`CREATE VIRTUAL TABLE f USING fts5(sender, subject, body, tokenize='${tokenize}')`);
  for (const [id, ...cols] of CORPUS) {
    db.exec({ sql: 'INSERT INTO f (rowid, sender, subject, body) VALUES (?, ?, ?, ?)', bind: [id, ...cols.map((c) => (fold ? indexText(c) : c))] });
  }
  const results = CASES.map(([q, want]) => {
    const m = fold ? ftsQuery(q) : quoteTerms(q);
    let got;
    try { got = m ? db.selectValues('SELECT rowid FROM f WHERE f MATCH ? ORDER BY rowid', [m]).map(Number) : []; } catch (e) { got = String(e); }
    return { q, want, got, ok: JSON.stringify(got) === JSON.stringify(want) };
  });
  db.close();
  return results;
}

function hasBytes(hay, needle) {
  const n = new TextEncoder().encode(needle);
  outer: for (let i = 0; i <= hay.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
}

/** Words that must never appear in an encrypted store file (and do appear in a plain one). */
export const LEAK_PROBES = ['KIRMIZI', 'kirmizi', 'istanbul', 'Invoice', 'invoice', 'acme', '東京', '議事録', 'quick brown', 'Toplantı'];

const toRow = ([id, sender, subject, body]) => ({ id, sender, subject, snippet: body, date: `2026-11-${String((id % 28) + 1).padStart(2, '0')}`, unread: id % 2 === 0 });

export async function searchUnits(check, { info = console.log } = {}) {
  const sqlite3 = await sqlite3InitModule();

  // --- 1. Folding and tokenizing (pure). Expected values by hand.
  check(foldText('KIRMIZI') === 'kirmizi' && foldText('kırmızı') === 'kirmizi' && foldText('İSTANBUL') === 'istanbul' && foldText('ıİIi') === 'iiii',
    `G-02 fold: Turkish ı/İ/I/i all fold to i (${foldText('ıİIi')})`);
  check(foldText('ŞĞÇÖÜ şğçöü') === 'sgcou sgcou' && foldText('Ş'.normalize('NFD')) === 's', 'G-02 fold: ş ğ ç ö ü drop their diacritics, NFC and NFD input alike');
  check(foldText('ガイド') === 'ガイド' && foldText('ガイド') !== foldText('カイド'), 'G-02 fold: kana voicing marks are kept (ガ ≠ カ)');
  check(JSON.stringify(tokens('東京都での会議 e-posta İLK')) === JSON.stringify(['東', '京', '都', 'で', 'の', '会', '議', 'e', 'posta', 'ilk']),
    `G-02 tokens: CJK one token per character, Latin runs split on punctuation (${JSON.stringify(tokens('東京都での会議 e-posta İLK'))})`);
  check(JSON.stringify(tokens('서울 회의')) === JSON.stringify(['서', '울', '회', '의']), 'G-02 tokens: Hangul one token per syllable (NFC kept)');
  check(ftsQuery('   ') === null && ftsQuery('--') === null && ftsQuery('東京 a"b') === '"東 京" "a b"',
    `G-02 ftsQuery: each term becomes one phrase of its tokens; punctuation-only input searches nothing (${ftsQuery('東京 a"b')})`);

  // --- 2. Tokenizer bake-off.
  const table = {};
  for (const [name, cand] of Object.entries(CANDIDATES)) {
    const res = runCandidate(sqlite3, cand);
    table[name] = res;
    const fails = res.filter((r) => !r.ok);
    info(`INFO G-02 tokenizer "${name}": ${res.length - fails.length}/${res.length} cases${fails.length ? `; misses: ${fails.map((r) => `${r.q}→${JSON.stringify(r.got)}`).join(', ')}` : ''}`);
  }
  const chosen = table['app fold + unicode61 (chosen)'];
  check(chosen.every((r) => r.ok), `G-02 tokenizer (chosen): all ${chosen.length} Turkish / English / CJK cases return exactly the expected rows (${chosen.filter((r) => !r.ok).map((r) => `${r.q}→${JSON.stringify(r.got)}`).join(', ') || 'no misses'})`);
  const p104 = table['unicode61 remove_diacritics 2 (P1.04)'];
  const miss = (res, q) => !res.find((r) => r.q === q).ok;
  check(miss(p104, 'kırmızı') && miss(p104, 'ıstanbul') && miss(p104, 'sik') && miss(p104, '東京'),
    'G-02 tokenizer (evidence): the P1.04 unicode61 tokenizer misses kırmızı ↔ KIRMIZI, ıstanbul, sik ↔ Sık and CJK words inside a run — why the app folds first');
  check(miss(table['trigram remove_diacritics 1'], '東京') && miss(table['trigram remove_diacritics 1'], '서울') && miss(table['trigram remove_diacritics 1'], 'kırmızı'),
    'G-02 tokenizer (evidence): trigram finds nothing for 2-character CJK / Hangul words and still misses ı ↔ I');

  // --- 3. Encrypted store: keys, row encryption, hashed FTS.
  const keys = await generateKeys();
  let exported = null;
  try { await crypto.subtle.exportKey('raw', keys.enc); exported = 'enc exported'; } catch { /* expected */ }
  try { await crypto.subtle.exportKey('raw', keys.mac); exported = 'mac exported'; } catch { /* expected */ }
  check(exported === null && keys.enc.extractable === false && keys.mac.extractable === false, 'G-02 keys: AES-GCM and HMAC keys are non-extractable');
  const blob = await encryptRow(keys, toRow(CORPUS[0]));
  check(JSON.stringify(await decryptRow(keys, 1, blob)) === JSON.stringify({ sender: 'Ayşe Yılmaz', subject: 'Toplantı notları', snippet: 'KIRMIZI dosya masada' }),
    'G-02 row encryption: AES-GCM round-trip returns the row');
  let swapped = 'decrypted';
  try { await decryptRow(keys, 2, blob); } catch { swapped = 'rejected'; }
  check(swapped === 'rejected', 'G-02 row encryption: a ciphertext moved to another row id is rejected (id bound as AAD)');
  const h = makeTokenHasher(keys.mac);
  const [a1, a2] = [await h('istanbul'), await h('istanbul')];
  const other = makeTokenHasher((await generateKeys()).mac);
  check(a1 === a2 && /^[0-9a-f]{20}$/.test(a1) && a1 !== (await h('istanbu')) && a1 !== (await other('istanbul')),
    `G-02 token hash: deterministic per key, 80-bit hex, differs per token and per key (${a1})`);

  const plain = new sqlite3.oo1.DB(':memory:');
  plain.exec(`CREATE TABLE m (id INTEGER PRIMARY KEY, sender, subject, snippet);
    CREATE VIRTUAL TABLE f USING fts5(sender, subject, snippet, tokenize='unicode61 remove_diacritics 0');`);
  const synth = makeRows(3000).map((r) => ({ ...r, id: r.id + 100 }));
  const rows = [...CORPUS.map(toRow), ...synth];
  for (const r of rows) {
    plain.exec({ sql: 'INSERT INTO m VALUES (?, ?, ?, ?)', bind: [r.id, r.sender, r.subject, r.snippet] });
    plain.exec({ sql: 'INSERT INTO f (rowid, sender, subject, snippet) VALUES (?, ?, ?, ?)', bind: [r.id, indexText(r.sender), indexText(r.subject), indexText(r.snippet)] });
  }
  const sec = new sqlite3.oo1.DB(':memory:');
  const seed = await seedSecure(sec, rows, keys, 1000);
  check(seed.rows === rows.length && seed.uniqueTokens > 0, `G-02 secure seed: ${seed.rows} rows encrypted and indexed (${JSON.stringify(seed)})`);
  const plainHits = (q) => { const m = ftsQuery(q); return m ? plain.selectValues('SELECT rowid FROM f WHERE f MATCH ? ORDER BY rowid', [m]).map(Number) : []; };
  const diffs = [];
  for (const [q, want] of [...CASES, ['fox', null], ['çiçek', null], ['ağaç gün', null], ['ışığı', null]]) {
    const got = (await secureSearch(sec, keys, q, 100000)).map((r) => r.id).sort((x, y) => x - y);
    const exp = want ?? plainHits(q);
    if (JSON.stringify(got.filter((id) => id < 100 || want === null)) !== JSON.stringify(exp) || (want === null && exp.length === 0)) diffs.push(`${q}: ${got.length} vs ${exp.length}`);
  }
  check(diffs.length === 0, `G-02 secure search: hashed-token FTS returns the same rows as the plain index for all ${CASES.length + 4} queries (${diffs.join('; ') || 'no differences'})`);
  const top = await secureSearch(sec, keys, 'KIRMIZI');
  check(top.length === 1 && top[0].id === 1 && top[0].subject === 'Toplantı notları', 'G-02 secure search: hits come back decrypted for the result list');
  const page = await secureListPage(sec, keys, 0, 50);
  check(page.length === 50 && page.every((r) => typeof r.subject === 'string') && page[0].date >= page[49].date, 'G-02 secure list page: 50 rows newest first, decrypted');

  const plainBytes = sqlite3.capi.sqlite3_js_db_export(plain);
  const secBytes = sqlite3.capi.sqlite3_js_db_export(sec);
  const plainLeaks = LEAK_PROBES.filter((w) => hasBytes(plainBytes, w) || hasBytes(plainBytes, foldText(w)));
  const secLeaks = LEAK_PROBES.filter((w) => hasBytes(secBytes, w) || hasBytes(secBytes, foldText(w)) || hasBytes(secBytes, tokens(w).join(' ')));
  check(plainLeaks.length >= 8, `G-02 leak probe control: the plain store file contains the probe words (${plainLeaks.length}/${LEAK_PROBES.length})`);
  check(secLeaks.length === 0, `G-02 encrypted store file holds none of the probe words in plain, folded or tokenized form (${secLeaks.join(', ') || 'none found'})`);
  info(`INFO G-02 encrypted store: ${rows.length} rows, ${Math.round(secBytes.length / 1024)} KiB vs plain ${Math.round(plainBytes.length / 1024)} KiB`);

  const wrong = await generateKeys();
  const wrongHits = await secureSearch(sec, wrong, 'istanbul');
  let wrongPage = 'decrypted';
  try { await secureListPage(sec, wrong, 0, 1); } catch { wrongPage = 'rejected'; }
  check(wrongHits.length === 0 && wrongPage === 'rejected', 'G-02 crypto-erase: with another key the index finds nothing and rows do not decrypt');
  sec.exec('DELETE FROM secure_messages WHERE id = 4; DELETE FROM fts_secure WHERE rowid = 4;');
  check((await secureSearch(sec, keys, 'şirket')).length === 0, 'G-02 secure delete: a deleted row leaves the contentless index (contentless_delete=1)');
  check(SECURE_SCHEMA_SQL.includes("content=''") && SECURE_SCHEMA_SQL.includes('contentless_delete=1'), 'G-02 secure schema: FTS5 table is contentless (no text copy in the index)');
  plain.close();
  sec.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = [];
  await searchUnits((ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures.push(msg); });
  console.log(failures.length ? `${failures.length} FAIL` : 'all PASS');
  process.exit(failures.length ? 1 : 0);
}
