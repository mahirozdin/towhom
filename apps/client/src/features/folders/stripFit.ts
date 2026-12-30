// SPDX-License-Identifier: AGPL-3.0-only
// What of the strip over the lists fits (P26.03): pure, so that it is tested without a screen.

const NAME_CHARACTERS = 16;
let segmenter: Intl.Segmenter | undefined;

/** A name for the strip: 16 characters as the reader counts them, then "…". */
export function shortName(name: string): string {
  if (name.length <= NAME_CHARACTERS) return name;
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const all = Array.from(segmenter.segment(name), (s) => s.segment);
  return all.length <= NAME_CHARACTERS ? name : `${all.slice(0, NAME_CHARACTERS).join('')}…`;
}

/**
 * The places of the items that go behind "{n} more". `widths` are those of the items, `more` that of the button. The first item (Primary)
 * and the open one are always shown; the others leave from the end.
 */
export function overflowing(widths: readonly number[], more: number, room: number, open: number): number[] {
  const sum = (some: readonly number[]) => some.reduce((a, b) => a + b, 0);
  if (sum(widths) <= room + 0.5) return [];
  let kept = widths.length - 1;
  while (kept > 1 && sum(widths.slice(0, kept)) + (open >= kept ? widths[open] ?? 0 : 0) + more > room + 0.5) kept--;
  return widths.map((_, i) => i).filter((i) => i >= kept && i !== open);
}
