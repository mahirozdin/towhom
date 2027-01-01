// SPDX-License-Identifier: AGPL-3.0-only
// What menus and dialogs share: the focus goes into them and comes back, never to <body>.
import { type RefObject, useCallback, useEffect, useLayoutEffect } from 'react';
import { placePanel } from './room';

const isLost = () => document.activeElement === null || document.activeElement === document.body;
const canTake = (el: HTMLElement | null): el is HTMLElement =>
  el !== null && el.isConnected && !el.matches(':disabled') && el.closest('[hidden],[inert]') === null;

/** The heading of what the user sees: where the focus goes when what had it is gone (one screen at a time, P22.02). */
export function restFocus(): void {
  const at = document.querySelector('[data-screen="settings"]') ? '#settings-title' : '#workspace-list-title, #workspace-reader-back';
  document.querySelector<HTMLElement>(at)?.focus();
}

/**
 * When the layer goes away its opener gets the focus again (without `opener`: what had it when the layer came). An opener
 * that went away too, such as a button in a row that was just archived, leaves it to the heading of the message list. A
 * focus that moved out of the layer before stays where it is.
 */
export function useFocusReturn(layer: RefObject<HTMLElement | null>, opener?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const node = layer.current;
    const at = document.activeElement;
    const before = opener?.current ?? (at instanceof HTMLElement && at !== document.body ? at : null);
    return () => {
      if (!isLost() && !node?.contains(document.activeElement)) return;
      if (canTake(before)) before.focus();
      // The same update may remove the opener right after this.
      queueMicrotask(() => {
        if (!isLost()) return;
        if (canTake(before)) before.focus();
        if (isLost()) restFocus();
      });
    };
  }, [layer, opener]);
}

/** Calls `onOutside` for a press outside the layer. The opener is left out: its own click closes the layer. */
export function usePressOutside(layer: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>, onOutside: () => void): void {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target || layer.current?.contains(target) || opener.current?.contains(target)) return;
      // A press on plain page would drop the focus to <body> after the opener got it back.
      if (!target.closest('a[href], button, input, select, textarea, iframe, [tabindex], [contenteditable]')) e.preventDefault();
      onOutside();
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [layer, opener, onOutside]);
}

const placeNow = (panel: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>, up: boolean) => {
  if (panel.current && opener.current) placePanel(panel.current, opener.current, up);
};

/**
 * Puts the panel where its button has room (`room.ts`): before the focus goes in, and again whenever the button or what is in the panel
 * may have changed. The returned function does it at once, for a panel whose content changes by itself.
 */
export function usePlaced(panel: RefObject<HTMLElement | null>, opener: RefObject<HTMLElement | null>, up: boolean): () => void {
  const place = useCallback(() => placeNow(panel, opener, up), [panel, opener, up]);
  useLayoutEffect(place);
  useEffect(() => {
    const again = (e: Event) => {
      if (!(e.target instanceof Node) || !panel.current?.contains(e.target)) place();
    };
    addEventListener('resize', again);
    document.addEventListener('scroll', again, true);
    return () => {
      removeEventListener('resize', again);
      document.removeEventListener('scroll', again, true);
    };
  }, [panel, place]);
  return place;
}
