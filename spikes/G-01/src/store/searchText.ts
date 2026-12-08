// SPDX-License-Identifier: AGPL-3.0-only
// G-02 spike (P1.05): the search tokenizer chosen for ADR-0002, done in TypeScript before FTS5 sees the
// text, so every surface (and the encrypted index, which only ever sees hashed tokens) tokenizes the same
// way regardless of the SQLite build. Deterministic rules only — no dictionary, no model (I-02):
//   - fold: NFC; Turkish I, İ and ı become i before lower-casing (so KIRMIZI = kırmızı = kirmizi and
//     İSTANBUL = istanbul = ıstanbul); Latin combining diacritics (U+0300–U+036F) are removed, so
//     ş ğ ç ö ü match s g c o u; other scripts' marks (kana voicing ゛, Indic vowel signs) are kept;
//   - tokens: each Han, Hiragana, Katakana or Hangul character is one token (CJK has no spaces, so a query
//     word is matched as a phrase of its characters = substring match of any length); every other run of
//     letters, digits and marks is one token, split at anything else (space, punctuation, "-").
// The index is fed the tokens joined by spaces with `unicode61 remove_diacritics 0`, which then only
// splits on those spaces. Pure functions: the K1 test runs them under Node.

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
const TOKEN = new RegExp(`[${CJK}]|(?:(?![${CJK}])[\\p{L}\\p{N}\\p{M}])+`, 'gu');

/** Search folding: Turkish-aware case folding plus Latin diacritic removal (index and query alike). */
export function foldText(s: string): string {
  return s
    .normalize('NFC')
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .normalize('NFC');
}

/** Folded tokens of a text, in order. */
export function tokens(s: string): string[] {
  return foldText(s).match(TOKEN) ?? [];
}

/** What the FTS5 column receives: the tokens joined by single spaces. */
export function indexText(s: string): string {
  return tokens(s).join(' ');
}

/** User text → one token group per whitespace-separated term; terms without a letter or digit are dropped. */
export function queryTokenGroups(input: string): string[][] {
  return input.split(/\s+/u).map(tokens).filter((g) => g.length > 0);
}

/** FTS5 MATCH expression: each group a quoted phrase, groups ANDed. Never parses user FTS5 syntax. */
export function phraseMatch(groups: string[][]): string | null {
  if (groups.length === 0) return null;
  return groups.map((g) => `"${g.join(' ').replace(/"/g, '""')}"`).join(' ');
}

/** User text → FTS5 MATCH expression over an `indexText` column, or null when there is nothing to search. */
export function ftsQuery(input: string): string | null {
  return phraseMatch(queryTokenGroups(input));
}
