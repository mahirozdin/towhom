// SPDX-License-Identifier: AGPL-3.0-only
// The on-screen keyboard (P22.20). Chrome on Android shrinks the page for it (`interactive-widget` in index.html). Safari on iOS
// lays it over the page and only its visualViewport gets smaller, so the app takes that much from its own height
// (`--keyboard`, css/workspace.ts): the lower bar of the composer stands on the keyboard.

/** Less than this is a bar of the browser or a rounding, no keyboard. */
const KEYBOARD_MIN_PX = 80;

/** Keeps `--keyboard` on the root element; returns what ends it. */
export function followKeyboard(): () => void {
  const seen = globalThis.visualViewport;
  if (!seen) return () => undefined;
  const { style } = document.documentElement;
  const follow = () => {
    // zoomed in with two fingers, the visible part is small without a keyboard
    const hidden = seen.scale === 1 ? Math.round(globalThis.innerHeight - seen.offsetTop - seen.height) : 0;
    if (hidden < KEYBOARD_MIN_PX) style.removeProperty('--keyboard');
    else style.setProperty('--keyboard', `${hidden}px`);
  };
  follow();
  seen.addEventListener('resize', follow);
  seen.addEventListener('scroll', follow);
  return () => {
    seen.removeEventListener('resize', follow);
    seen.removeEventListener('scroll', follow);
    style.removeProperty('--keyboard');
  };
}
