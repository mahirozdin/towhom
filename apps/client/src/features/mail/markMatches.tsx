// SPDX-License-Identifier: AGPL-3.0-only
// What a search found, marked in the rows of its results (P22.03, UX-05): the text is compared folded, character by character,
// as the search does (store/searchText.ts), so "ışık" marks "IŞIK" and the text stays as it was written. A word is marked from
// its start; Chinese, Japanese and Korean are written without spaces and are marked anywhere. The result is parts of the
// text, never markup: sender, subject and snippet are untrusted.
import type { SearchQuery } from '../../store/search';
import { foldText } from '../../store/searchText';

export interface TextPart {
  text: string;
  hit: boolean;
}

const WORD = /[\p{L}\p{N}]/u;
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** The words of a search field in the form they are compared in; what has no letter or digit finds nothing. */
export const searchWords = (input: string | undefined): string[] =>
  [...new Set((input ?? '').split(/\s+/u).map(foldText).filter((w) => WORD.test(w)))];

export function markMatches(text: string, words: readonly string[]): TextPart[] {
  if (words.length === 0 || text === '') return [{ text, hit: false }];
  // the folded text, and for each of its units where its character begins in the original
  let folded = '';
  const from: number[] = [];
  let at = 0;
  for (const c of text) {
    const f = foldText(c);
    for (let i = 0; i < f.length; i++) from.push(at);
    folded += f;
    at += c.length;
  }
  from.push(text.length);
  const hit = new Uint8Array(text.length);
  for (const word of words) {
    for (let i = folded.indexOf(word); i !== -1; i = folded.indexOf(word, i + 1)) {
      const before = i === 0 ? '' : (/.$/su.exec(folded.slice(Math.max(0, i - 2), i))?.[0] ?? '');
      if (UNSPACED.test(word) || !WORD.test(before)) hit.fill(1, from[i], from[i + word.length]);
    }
  }
  const parts: TextPart[] = [];
  for (let start = 0, i = 1; i <= text.length; i++) {
    if (i < text.length && hit[i] === hit[start]) continue;
    parts.push({ text: text.slice(start, i), hit: hit[start] === 1 });
    start = i;
  }
  return parts;
}

/** What is marked where: the free text everywhere, the words of a filter in its own field. */
export interface RowMarks {
  sender: readonly string[];
  subject: readonly string[];
  snippet: readonly string[];
}

export function rowMarks(q: SearchQuery): RowMarks {
  const text = searchWords(q.text);
  return { sender: [...text, ...searchWords(q.from)], subject: [...text, ...searchWords(q.subject)], snippet: text };
}

export function Marked({ text, words }: { text: string; words: readonly string[] | undefined }) {
  if (!words || words.length === 0) return text;
  return markMatches(text, words).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : p.text));
}
