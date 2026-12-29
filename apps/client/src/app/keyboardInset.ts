// SPDX-License-Identifier: AGPL-3.0-only
// The on-screen keyboard (P22.20). Chrome on Android shrinks the page for it (`interactive-widget` in index.html). Safari on iOS
// lays it over the page and only its visualViewport gets smaller, so the app takes that much from its own height
// (`--keyboard`, css/workspace.ts): the lower bar of the composer stands on the keyboard. No media query sees that
// keyboard either: `data-room` says how little it leaves (css/narrow.ts).

/** Less than this is a bar of the browser or a rounding, no keyboard. */
const KEYBOARD_MIN_PX = 80;
/** The heights of the media queries in css/narrow.ts (28rem, 20rem). */
const LOW_PX = 448;
const LOWEST_PX = 320;

/** Keeps `--keyboard` on the root element; returns what ends it. */
export function followKeyboard(): () => void {
  const seen = globalThis.visualViewport;
  if (!seen) return () => undefined;
  const { style, dataset } = document.documentElement;
  const follow = () => {
    // zoomed in with two fingers, the visible part is small without a keyboard
    const hidden = seen.scale === 1 ? Math.round(globalThis.innerHeight - seen.offsetTop - seen.height) : 0;
    const keyboard = hidden >= KEYBOARD_MIN_PX;
    if (keyboard) style.setProperty('--keyboard', `${hidden}px`);
    else style.removeProperty('--keyboard');
    const left = globalThis.innerHeight - hidden;
    if (keyboard && left <= LOW_PX) dataset['room'] = left <= LOWEST_PX ? 'lowest' : 'low';
    else delete dataset['room'];
  };
  follow();
  seen.addEventListener('resize', follow);
  seen.addEventListener('scroll', follow);
  return () => {
    seen.removeEventListener('resize', follow);
    seen.removeEventListener('scroll', follow);
    style.removeProperty('--keyboard');
    delete dataset['room'];
  };
}
