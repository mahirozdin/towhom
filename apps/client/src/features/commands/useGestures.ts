// SPDX-License-Identifier: AGPL-3.0-only
// The pointer handlers of a list (P26.08): they stay on the list and not on its rows, because a dragged row can leave the virtual list. What an
// event means is said by gestures.ts; a swipe runs its command, a drag goes on in dragStore.ts. The list takes the pointer while
// something is dragged, so that the frame of the reader cannot swallow it.
import { type MouseEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from 'react';
import { type DragPlan, type DragSession, startDrag } from '../folders/dragStore';
import { PointerGesture, type PointerSample, type Swipe } from './gestures';

export interface GestureHandlers {
  onPointerDown(e: PointerEvent<HTMLElement>): void;
  onPointerMove(e: PointerEvent<HTMLElement>): void;
  onPointerUp(e: PointerEvent<HTMLElement>): void;
  onPointerCancel(): void;
  onLostPointerCapture(): void;
  onClickCapture(e: MouseEvent<HTMLElement>): void;
}

export interface GestureUses {
  /** The row of a press, and whether it can be dragged from there. */
  row(at: Element): { row: HTMLElement; drag: boolean } | null;
  /** What dragging the row takes along; null = it cannot be dragged. */
  plan(row: HTMLElement): DragPlan | null;
  swipe?(row: HTMLElement, swipe: Swipe): void;
}

const sampleOf = (e: PointerEvent): PointerSample =>
  ({ x: e.clientX, y: e.clientY, t: e.timeStamp, pointerId: e.pointerId, pointerType: e.pointerType, button: e.button, buttons: e.buttons, ctrlKey: e.ctrlKey });

export function useGestures(uses: GestureUses): GestureHandlers {
  const latest = useRef(uses);
  useEffect(() => {
    latest.current = uses;
  });
  const [gesture] = useState(() => new PointerGesture());
  const pressed = useRef<HTMLElement | null>(null);
  const drag = useRef<DragSession | null>(null);
  useEffect(() => () => drag.current?.cancel(), []);
  return useMemo<GestureHandlers>(() => {
    const over = () => {
      drag.current = null;
      gesture.abort();
    };
    const stop = () => {
      drag.current?.cancel();
      over();
    };
    return {
      onPointerDown(e) {
        const at = latest.current.row(e.target as Element);
        pressed.current = at?.row ?? null;
        gesture.down(sampleOf(e), at?.drag ?? false);
        if (!at) gesture.refuse();
      },
      onPointerMove(e) {
        const what = gesture.move(sampleOf(e));
        const row = pressed.current;
        if (what === 'cancel') stop();
        else if (what === 'move') drag.current?.move(e.clientX, e.clientY);
        else if (what === 'start' && row) {
          const plan = latest.current.plan(row);
          drag.current = plan && startDrag(plan, e.clientX, e.clientY, over);
          if (!drag.current) {
            gesture.refuse();
            return;
          }
          row.focus({ preventScroll: true }); // not every browser gives a pressed button the focus
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch { /* the pointer is gone already, or there is no capture: the events still come while it is over the list */ }
        }
      },
      onPointerUp(e) {
        const row = pressed.current;
        const what = gesture.up(sampleOf(e), row?.getBoundingClientRect().width ?? 0, row !== null && getComputedStyle(row).direction === 'rtl');
        const session = drag.current;
        drag.current = null;
        if (what === 'drop') session?.drop(e.clientX, e.clientY);
        else if (what !== null && row) latest.current.swipe?.(row, what);
      },
      onPointerCancel: stop,
      onLostPointerCapture() {
        if (drag.current) stop(); // after a drop there is none
      },
      onClickCapture(e) {
        if (!gesture.swallows(e.detail)) return;
        e.preventDefault();
        e.stopPropagation();
      },
    };
  }, [gesture]);
}
