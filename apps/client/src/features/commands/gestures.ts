// SPDX-License-Identifier: AGPL-3.0-only
// What a pointer does on a row (P12.03, UX-06; P26.08, P26.09): the one place that tells a click, a swipe, a drag and a long press apart (docs/product/ux.md:
// "gesture-first interaction … a non-gesture alternative for every gesture"). `useGestures.ts` feeds it with the events of a list.
//   - Touch and pen swipe: a horizontal swipe on a row runs a command. Every gesture's command is also a palette entry, has a default
//     shortcut (read / unread: one key for each) and a button in the action bar, so no action needs a gesture.
//   - A swipe is a mostly horizontal move (|dx| ≥ 2·|dy|) of at least SWIPE_MIN_PX, or 40 % of the row width when the
//     row is narrower than that would make it, finished within SWIPE_MAX_MS; anything else is a tap or a scroll.
//   - In a right-to-left layout the directions mirror: "towards the start" is the archive swipe in both.
//   - A finger or a pen that rests for LONG_PRESS_MS and moves less than REST_MAX_PX is a long press: no swipe comes of it any more. Whoever
//     feeds it with events has the clock (`rest`). The same without a gesture: the box in place of the avatar.
//   - The main button of a mouse drags, from DRAG_MIN_PX on; below that it is a click. A second button, a release nobody saw or `abort`
//     (Escape, a lost capture, a window without focus) ends the drag without a drop. The click that ends a swipe, a drag or a long press is no press.
import type { CommandId } from './shortcuts';

export type Swipe = 'toStart' | 'toEnd';

export const SWIPE_MIN_PX = 64;
export const SWIPE_MAX_MS = 800;

/** Gesture → command. Each command here must also have a default shortcut (a toggle: its two directions), a palette entry and an action bar button. */
export const GESTURES: Readonly<Record<Swipe, CommandId>> = {
  toStart: 'mail.archive',
  toEnd: 'mail.toggleRead',
};

export interface PointerTrack {
  x: number;
  y: number;
  t: number;
  pointerType: string;
}

export function detectSwipe(start: PointerTrack, end: { x: number; y: number; t: number }, rowWidth: number, rtl = false): Swipe | null {
  if (!byFinger(start)) return null;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dt = end.t - start.t;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || dt < 0 || dt > SWIPE_MAX_MS) return null;
  const min = rowWidth > 0 ? Math.min(SWIPE_MIN_PX, rowWidth * 0.4) : SWIPE_MIN_PX;
  if (Math.abs(dx) < min || Math.abs(dx) < 2 * Math.abs(dy)) return null;
  const left = dx < 0;
  return left !== rtl ? 'toStart' : 'toEnd';
}

/** From here on a pressed mouse drags [PROPOSED]. */
export const DRAG_MIN_PX = 6;

/** A finger that rests so long selects the row [PROPOSED]. */
export const LONG_PRESS_MS = 500;
/** From here on it moves [PROPOSED]. */
export const REST_MAX_PX = 10;

/** What is read of a pointer event. */
export interface PointerSample extends PointerTrack {
  pointerId: number;
  button: number;
  buttons: number;
  ctrlKey: boolean;
}

const byFinger = (e: PointerTrack) => e.pointerType === 'touch' || e.pointerType === 'pen';

/** One press after the other on the rows of one list. */
export class PointerGesture {
  private start: PointerSample | null = null;
  private drags = false;
  private dragging = false;
  /** It stayed where it came down. */
  private rests = false;
  /** The click that is still to come belongs to this gesture. */
  private ends: 'swipe' | 'drag' | 'press' | null = null;

  /** A press on a row. `drag`: it can be dragged from here. */
  down(e: PointerSample, drag: boolean): null {
    // touch fires no click after a long drag, so what is left of the last gesture must not swallow this one's
    this.ends = null;
    this.dragging = false;
    this.start = e;
    this.rests = byFinger(e);
    this.drags = drag && e.pointerType === 'mouse' && e.button === 0 && !e.ctrlKey;
    return null;
  }

  move(e: PointerSample): 'start' | 'move' | 'cancel' | null {
    const { start } = this;
    if (!start || e.pointerId !== start.pointerId) return null;
    if (Math.hypot(e.x - start.x, e.y - start.y) >= REST_MAX_PX) this.rests = false;
    if (!this.drags) return null;
    if (e.buttons !== 1) return this.abort();
    if (this.dragging) return 'move';
    if (Math.hypot(e.x - start.x, e.y - start.y) < DRAG_MIN_PX) return null;
    this.dragging = true;
    this.ends = 'drag';
    return 'start';
  }

  /** LONG_PRESS_MS went by since `down`. */
  rest(): 'press' | null {
    if (!this.start || !this.rests) return null;
    this.start = null;
    this.ends = 'press';
    return 'press';
  }

  /** The last press was a long one. */
  get pressed(): boolean {
    return this.ends === 'press';
  }

  /** A finger or a pen is down, or was until its long press: a context menu now is what the browser makes of the same. */
  get byFinger(): boolean {
    return this.pressed || (this.start !== null && byFinger(this.start));
  }

  /** `rowWidth`, `rtl`: of the row that was pressed. */
  up(e: PointerSample, rowWidth: number, rtl = false): 'drop' | Swipe | null {
    const { start } = this;
    if (!start || e.pointerId !== start.pointerId) return null;
    this.start = null;
    if (this.dragging) {
      this.dragging = false;
      return 'drop';
    }
    const swipe = detectSwipe(start, e, rowWidth, rtl);
    if (swipe !== null) this.ends = 'swipe';
    return swipe;
  }

  /** The press is over without a result; says whether that ended a drag. */
  abort(): 'cancel' | null {
    this.start = null;
    if (!this.dragging) return null;
    this.dragging = false;
    return 'cancel';
  }

  /** What was pressed cannot be dragged after all: it stays a press. */
  refuse(): void {
    this.abort();
    this.ends = null;
  }

  /** Whether this click ends the gesture and presses nothing. `detail` 0 after a drag or a long press: it was a key. */
  swallows(detail: number): boolean {
    const { ends } = this;
    this.ends = null;
    return ends === 'swipe' || (ends !== null && detail > 0);
  }
}
