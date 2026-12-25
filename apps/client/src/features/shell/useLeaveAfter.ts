// SPDX-License-Identifier: AGPL-3.0-only
import { type RefObject, useEffect, useRef, useState } from 'react';

/**
 * Calls `onEnd` after `ms` (null = never), counted again from the start for a new `turn`. The time stands still while the
 * pointer or the focus is on the card: nobody loses a notice while reading it or on the way to its button.
 */
export function useLeaveAfter(card: RefObject<HTMLElement | null>, ms: number | null, turn: unknown, onEnd: () => void): { held: boolean } {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  const end = useRef(onEnd);
  useEffect(() => {
    end.current = onEnd;
  });
  useEffect(() => {
    const el = card.current;
    if (!el) return undefined;
    const enter = () => setPointer(true);
    const leave = () => setPointer(false);
    // on the page: the element that has the focus may go away without a word
    const moved = () => setFocus(el.contains(document.activeElement));
    const lost = (e: FocusEvent) => {
      if (e.relatedTarget === null) setFocus(false);
    };
    el.addEventListener('pointerenter', enter);
    el.addEventListener('pointerleave', leave);
    document.addEventListener('focusin', moved);
    el.addEventListener('focusout', lost);
    return () => {
      el.removeEventListener('pointerenter', enter);
      el.removeEventListener('pointerleave', leave);
      document.removeEventListener('focusin', moved);
      el.removeEventListener('focusout', lost);
    };
  }, [card]);
  const held = pointer || focus;
  const left = useRef(ms);
  useEffect(() => {
    left.current = ms;
  }, [ms, turn]);
  useEffect(() => {
    if (ms === null || held || left.current === null) return undefined;
    const from = Date.now();
    const h = setTimeout(() => end.current(), left.current);
    return () => {
      clearTimeout(h);
      if (left.current !== null) left.current = Math.max(left.current - (Date.now() - from), 0);
    };
  }, [ms, turn, held]);
  return { held };
}
