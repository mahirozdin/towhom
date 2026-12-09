// SPDX-License-Identifier: AGPL-3.0-only
// Search tokenizer decided in ADR-0002 (G-02, P1.05), run in TypeScript before FTS5 sees the text so every surface
// (and a native-plugin fallback) tokenizes identically. Deterministic rules only: no dictionary, no model (I-02).
//   - fold: NFC; Turkish I, İ and ı become i before lower-casing; Latin combining diacritics (U+0300–U+036F) are
//     removed (ş ğ ç ö ü = s g c o u); other scripts' marks are kept (kana ガ ≠ カ);
//   - tokens: each Han / Hiragana / Katakana / Hangul character is one token (a query word is matched as the phrase
//     of its characters); every other run of letters, digits and marks is one token.
// The encrypted index never sees these tokens, only their keyed hashes (crypto.ts).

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

/** User text → one token group per whitespace-separated term; terms without a letter or digit are dropped. */
export function queryTokenGroups(input: string): string[][] {
  return input.split(/\s+/u).map(tokens).filter((g) => g.length > 0);
}

/** FTS5 MATCH expression: each group a quoted phrase, groups ANDed. User input never reaches FTS5 syntax. */
export function phraseMatch(groups: string[][]): string | null {
  if (groups.length === 0) return null;
  return groups.map((g) => `"${g.join(' ').replace(/"/g, '""')}"`).join(' ');
}
