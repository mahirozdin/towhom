// SPDX-License-Identifier: AGPL-3.0-only
// Narrowing a short list by typing (the command palette, a menu with a search field): compared without case and accents
// and with Turkish dotted and dotless i folded together.

/** Lowercase, accents removed, ı/İ folded to i: the form both the query and the labels are compared in. */
export function foldText(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[ıİI]/g, 'i').toLowerCase().replace(/\s+/g, ' ').trim();
}

function rank(label: string, words: readonly string[], query: string): number {
  if (label.startsWith(query)) return 0;
  if (words.some((w) => w.startsWith(query))) return 1;
  return 2;
}

/** What a list that is narrowed by typing needs of its entries. */
export interface TextEntry {
  label: string;
  /** Extra words that find the entry. */
  keywords?: readonly string[];
}

/** The entries that hold every word of `query` in the label or a keyword; the closest matches come first. */
export function filterByText<T extends TextEntry>(entries: readonly T[], query: string): T[] {
  const q = foldText(query);
  if (q === '') return [...entries];
  const terms = q.split(' ');
  const hits: { c: T; r: number; i: number }[] = [];
  entries.forEach((c, i) => {
    const label = foldText(c.label);
    const hay = [label, ...(c.keywords ?? []).map(foldText)].join(' ');
    if (!terms.every((t) => hay.includes(t))) return;
    hits.push({ c, r: rank(label, hay.split(' '), q), i });
  });
  return hits.sort((a, b) => a.r - b.r || a.i - b.i).map((h) => h.c);
}
