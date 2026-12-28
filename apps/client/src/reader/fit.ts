// SPDX-License-Identifier: AGPL-3.0-only
// The size of a message in its frame (P22.31): the frame is as high as the message at the width it has, and a mail that is
// wider than the frame is made smaller. All of it is the host's work from outside, through styles of the elements: the
// document, its policy and the sandbox stay as they are, and nothing of the mail has a part in it.

/** A mail gets no smaller than this; what is still wider scrolls sideways. */
export const MIN_ZOOM = 0.5;

/** The height a browser gives a frame by itself: what a mail that is sized by the height of its window starts from. */
const OWN_HEIGHT = 150;
/** Steps to the height of such a mail: it grows with the frame. */
const MAX_STEPS = 12;
const HEIGHT_UNIT = /\d(?:[dls]?v(?:h|b|min|max))\b/i;

/** Whether the styles of the message use the height of its window (vh and its kind). In no window such a text has no size. */
function usesWindowHeight(root: Element): boolean {
  return [...root.querySelectorAll('style, [style]')].some((el) => HEIGHT_UNIT.test(el.localName === 'style' ? el.textContent : el.getAttribute('style') ?? ''));
}

/** Measures the message again and sizes the frame. The place in what scrolls around the frame stays. */
export function fitFrame(frame: HTMLIFrameElement, shrink: boolean): void {
  const root = frame.contentDocument?.documentElement;
  if (!root) return;
  const box = frame.parentElement;
  const held = box?.style.minHeight ?? '';
  // The box keeps its height while the frame has none: what scrolls around it would lose its place.
  if (box) box.style.minHeight = `${box.offsetHeight}px`;
  const tall = usesWindowHeight(root);
  frame.style.height = tall ? `${OWN_HEIGHT}px` : '0'; // a document is never lower than its frame
  root.style.zoom = '';
  root.style.overflowY = 'hidden'; // a vertical scrollbar would take width from the measure
  let zoom = 1;
  if (shrink) {
    // the narrower mail is laid out anew and may need a second step
    for (let step = 0; step < 2 && zoom > MIN_ZOOM && root.scrollWidth > root.clientWidth; step++) {
      zoom = Math.max(MIN_ZOOM, (zoom * root.clientWidth) / root.scrollWidth);
      root.style.zoom = String(zoom);
    }
  }
  // WebKit rounds the height of a smaller document down
  const measure = () => (zoom === 1 ? root.scrollHeight : Math.max(root.scrollHeight, Math.ceil(root.getBoundingClientRect().height)));
  let height = measure();
  frame.style.height = `${height}px`;
  // The frame follows a mail that grows with it as long as each step is smaller than the one before. Any other would grow
  // without end: it keeps its first height and scrolls.
  const first = height;
  for (let step = 0, last = Infinity; tall && step < MAX_STEPS; step++) {
    const grown = measure() - height;
    if (grown <= 0) break;
    height = grown < last ? height + grown : first;
    frame.style.height = `${height}px`;
    if (grown >= last) break;
    last = grown;
  }
  const bar = frame.clientHeight - root.clientHeight; // a horizontal scrollbar stands below the message, not on it
  if (bar > 0) frame.style.height = `${height + bar}px`;
  root.style.overflowY = '';
  if (box) box.style.minHeight = held;
}
