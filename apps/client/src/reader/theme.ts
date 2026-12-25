// SPDX-License-Identifier: AGPL-3.0-only
// Text messages look like the app (P22.04): its colours, contrast and text size, for the frame that cannot read them itself.
// HTML mail never gets them: it stays as its sender made it, on white.
import { useMemo, useSyncExternalStore } from 'react';
import { currentAppearance, subscribeAppearance } from '../design/appearance';
import { palettes, tokens } from '../design/tokens';
import type { ReaderTheme } from './frame';

const QUERIES = ['(prefers-color-scheme: dark)', '(prefers-contrast: more)'] as const;
const query = (q: string) => (typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(q) : null);

function subscribe(changed: () => void): () => void {
  const stop = subscribeAppearance(changed);
  const lists = QUERIES.map(query);
  for (const l of lists) l?.addEventListener?.('change', changed);
  return () => {
    stop();
    for (const l of lists) l?.removeEventListener?.('change', changed);
  };
}

/** What decides the look, as one value that can be compared. */
function snapshot(): string {
  const { theme, textScale, rootFontPx } = currentAppearance();
  const asked = globalThis.document?.documentElement.getAttribute('data-contrast');
  const dark = theme === 'system' ? query(QUERIES[0])?.matches === true : theme === 'dark';
  const more = asked ? asked === 'more' : query(QUERIES[1])?.matches === true;
  return [dark ? 'dark' : 'light', more ? 'more' : 'standard', tokens.fontSize.reading * textScale * (rootFontPx / 16)].join(' ');
}

export function useReaderTheme(): ReaderTheme {
  const look = useSyncExternalStore(subscribe, snapshot, () => 'light standard 16');
  return useMemo(() => {
    const [theme, contrast, fontPx] = look.split(' ');
    const colors = palettes[theme === 'dark' ? 'dark' : 'light'][contrast === 'more' ? 'more' : 'standard'];
    return { fontPx: Number(fontPx), lineHeight: tokens.lineHeight.reading, color: colors.text, background: colors.bg };
  }, [look]);
}
