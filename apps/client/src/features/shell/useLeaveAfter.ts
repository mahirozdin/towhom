// SPDX-License-Identifier: AGPL-3.0-only
import { type RefObject, useEffect, useRef, useState } from 'react';

/**
 * Calls `onEnd` after `ms` (null = never), counted again from the start for a new `turn`. The time stands still while the
 * pointer or the focus is on the card: nobody loses a notice while reading it or on the way to its button.
 * `touches`: a finger does not rest on the card as a pointer does, so each touch in it starts the time again, and the focus it leaves there does
 * not hold it (P26.09).
 */
export function useLeaveAfter(card: RefObject<HTMLElement | null>, ms: number | null, turn: unknown, onEnd: () => void, touches = false): { held: boolean } {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  /** How often a finger was on it. */
  const [again, setAgain] = useState(0);
  const end = useRef(onEnd);
  useEffect(() => {
    end.current = onEnd;
  });
  useEffect(() => {
    const el = card.current;
    if (!el) return undefined;
    let finger = false;
    const enter = () => setPointer(true);
    const leave = (e: PointerEvent) => {
      setPointer(false);
      if (touches && e.pointerType === 'touch') setAgain((n) => n + 1);
    };
    // on the page: the element that has the focus may go away without a word
    const moved = () => setFocus(el.contains(document.activeElement) && !finger);
    const down = (e: PointerEvent) => {
      finger = touches && e.pointerType === 'touch';
      if (finger) setFocus(false);
    };
    const key = () => {
      finger = false;
      moved();
    };
    const lost = (e: FocusEvent) => {
      if (e.relatedTarget === null) setFocus(false);
    };
    el.addEventListener('pointerenter', enter);
    el.addEventListener('pointerleave', leave);
    document.addEventListener('focusin', moved);
    el.addEventListener('focusout', lost);
    if (touches) {
      el.addEventListener('pointerdown', down);
      el.addEventListener('keydown', key);
    }
    return () => {
      el.removeEventListener('pointerenter', enter);
      el.removeEventListener('pointerleave', leave);
      document.removeEventListener('focusin', moved);
      el.removeEventListener('focusout', lost);
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('keydown', key);
    };
  }, [card, touches]);
  const held = pointer || focus;
  const left = useRef(ms);
  useEffect(() => {
    left.current = ms;
  }, [ms, turn, again]);
  useEffect(() => {
    if (ms === null || held || left.current === null) return undefined;
    const from = Date.now();
    const h = setTimeout(() => end.current(), left.current);
    return () => {
      clearTimeout(h);
      if (left.current !== null) left.current = Math.max(left.current - (Date.now() - from), 0);
    };
  }, [ms, turn, held, again]);
  return { held };
}
