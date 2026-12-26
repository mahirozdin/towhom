// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard focus inside a modal dialog (P17.07 accessibility audit; docs/product/ux.md: full keyboard operability,
// WAI-ARIA dialog pattern). An `aria-modal` dialog tells a screen reader that nothing outside it exists, so Tab and
// Shift+Tab must not walk out of it either: from the last focusable element Tab wraps to the first, from the first
// Shift+Tab wraps to the last, and a dialog with one (or no) focusable element keeps the focus where it is.

const FOCUSABLE = [
  'a[href]', 'area[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])', 'select:not([disabled])',
  'textarea:not([disabled])', 'iframe', '[contenteditable]:not([contenteditable="false"])', '[tabindex]:not([tabindex="-1"])',
].join(',');

/** The elements of `root` that Tab reaches, in document order (hidden and inert subtrees left out). */
export function tabStops(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.closest('[hidden],[inert]') === null);
}

/** The keyboard event fields the trap reads. */
export interface TabKey {
  key: string;
  shiftKey: boolean;
  preventDefault(): void;
}

/**
 * Keeps Tab / Shift+Tab inside `root` (a dialog's onKeyDown). Returns true when it moved or held the focus itself.
 * Any other key, or a Tab between two inner stops, is left to the browser.
 */
export function trapTab(e: TabKey, root: Element | null): boolean {
  if (e.key !== 'Tab' || root === null) return false;
  const stops = tabStops(root);
  const active = root.ownerDocument.activeElement;
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (first === undefined || last === undefined) {
    e.preventDefault();
    return true;
  }
  const inside = active !== null && root.contains(active);
  // a focused heading or panel is no stop itself: before the first one, Shift+Tab would leave the dialog
  const beforeFirst = active !== null && (active.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const edge = e.shiftKey ? active === first || beforeFirst : active === last;
  if (inside && !edge) return false;
  e.preventDefault();
  (e.shiftKey ? last : first).focus();
  return true;
}
