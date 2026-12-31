// SPDX-License-Identifier: AGPL-3.0-only
// Where a panel at its button has room (P26.17): on its own side while it fits there or that side has more room, else on the other one;
// never higher than the room it has, then it scrolls in itself. Room ends at the window and at everything that would cut the panel off,
// such as the scrolling part of a dialog between its head and its foot. Inside `[data-menu-room]` that element is the room, and the
// panel stands over whatever scrolls in it. In a panel with a list of its own (`.menu-search`, P26.18) that list scrolls.

interface Bounds { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }

const within = (a: Bounds, el: Element): Bounds => {
  const r = el.getBoundingClientRect();
  return { top: Math.max(a.top, r.top), bottom: Math.min(a.bottom, r.bottom), left: Math.max(a.left, r.left), right: Math.min(a.right, r.right) };
};
const windowBounds = (): Bounds => ({ top: 0, bottom: innerHeight, left: 0, right: document.documentElement.clientWidth });

/** What cuts off a panel that stands in `box`, the element its place is counted from. */
function cutting(box: Element | null): Bounds {
  let bounds = windowBounds();
  for (let el = box; el instanceof HTMLElement && el !== document.body;) {
    const { display, position, overflowX, overflowY } = getComputedStyle(el);
    // an element without a box of its own cuts nothing
    if (display !== 'contents' && (overflowX !== 'visible' || overflowY !== 'visible')) bounds = within(bounds, el);
    if (position === 'fixed') break;
    el = position === 'absolute' ? el.offsetParent : el.parentElement;
  }
  return bounds;
}

/** The other side is taken only when the own one is too small and the other one has more. */
const flips = (height: number, own: number, other: number) => height > own && other > own;

/** The upper edge of the panel on the screen, as laid out: an animation that moves it counts nothing. */
function edge(panel: HTMLElement): number {
  const box = panel.offsetParent;
  return panel.offsetTop + (box ? box.getBoundingClientRect().top + box.clientTop - box.scrollTop : 0);
}

function limit(panel: HTMLElement, height: number, room: number): void {
  if (height <= room) return;
  panel.style.maxBlockSize = `${Math.max(0, Math.floor(room))}px`;
  panel.style.overflowY = 'auto';
}

/** Puts a `.menu` on the side with room and gives it at most the height of that room. `up`: its own side is above the button. */
export function placePanel(panel: HTMLElement, opener: HTMLElement, up: boolean): void {
  // without its limit a list has more in view and may lose its place
  const scrolled = [panel, ...panel.querySelectorAll('[role="listbox"]')].map((el) => [el, el.scrollTop] as const);
  for (const name of ['position', 'inset', 'max-block-size', 'overflow-y']) panel.style.removeProperty(name);
  panel.classList.toggle('menu-up', up);
  if (getComputedStyle(panel).position === 'fixed') return; // a sheet of the phone
  const height = panel.offsetHeight;
  const zone = panel.closest('[data-menu-room]');
  if (zone) {
    const bounds = within(windowBounds(), zone);
    const at = opener.getBoundingClientRect();
    const gap = 0.25 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize || '16');
    const [below, above] = [bounds.bottom - at.bottom - gap, at.top - gap - bounds.top];
    const over = up !== flips(height, up ? above : below, up ? below : above);
    const width = panel.offsetWidth;
    const start = getComputedStyle(panel).direction === 'rtl' ? at.right - width : at.left;
    const left = Math.max(bounds.left, Math.min(start, bounds.right - width));
    panel.style.position = 'fixed';
    panel.style.inset = over ? `auto auto ${innerHeight - at.top + gap}px ${left}px` : `${at.bottom + gap}px auto auto ${left}px`;
    limit(panel, height, over ? above : below);
  } else {
    const bounds = cutting(panel.offsetParent);
    const roomOf = (over: boolean) => (over ? edge(panel) + height - bounds.top : bounds.bottom - edge(panel));
    const own = roomOf(up);
    let room = own;
    if (height > own) {
      const before = panel.offsetTop;
      panel.classList.toggle('menu-up', !up);
      const other = panel.offsetTop === before ? 0 : roomOf(!up); // under a bar it has one place only
      if (flips(height, own, other)) room = other;
      else panel.classList.toggle('menu-up', up);
    }
    limit(panel, height, room);
  }
  for (const [el, top] of scrolled) if (el.scrollTop !== top) el.scrollTop = top;
}
