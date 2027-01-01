// SPDX-License-Identifier: AGPL-3.0-only
import { type FocusEvent, useCallback, useEffect, useRef, useState } from 'react';

const TOOLTIP_DELAY_MS = 500;

/** When a tooltip shows: a moment after the pointer or the focus of the keyboard came, until they leave or Escape. */
export function useTooltip() {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setShown(false);
  }, []);
  const soon = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(true), TOOLTIP_DELAY_MS);
  }, []);
  const onFocus = useCallback((e: FocusEvent<HTMLElement>) => {
    // a finger or a restored focus after it asks for no explanation (P22.46)
    if (e.target.matches(':focus-visible')) soon();
  }, [soon]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!shown) return undefined;
    // on the page: the pointer may rest on this button while the focus is elsewhere
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShown(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [shown]);
  return { shown, soon, hide, onFocus };
}
