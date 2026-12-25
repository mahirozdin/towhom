// SPDX-License-Identifier: AGPL-3.0-only
// Touch gestures on inbox rows (P12.03, UX-06; docs/product/ux.md: "gesture-first interaction … a non-gesture
// alternative for every gesture"). A horizontal swipe on a row runs a command; every gesture's command is also a
// palette entry, has a default shortcut (read / unread: one key for each) and a button in the action bar, so no action
// needs a gesture.
//   - Only touch and pen pointers swipe; a mouse drag selects text as usual.
//   - A swipe is a mostly horizontal move (|dx| ≥ 2·|dy|) of at least SWIPE_MIN_PX, or 40 % of the row width when the
//     row is narrower than that would make it, finished within SWIPE_MAX_MS; anything else is a tap or a scroll.
//   - In a right-to-left layout the directions mirror: "towards the start" is the archive swipe in both.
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
  if (start.pointerType !== 'touch' && start.pointerType !== 'pen') return null;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dt = end.t - start.t;
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || dt < 0 || dt > SWIPE_MAX_MS) return null;
  const min = rowWidth > 0 ? Math.min(SWIPE_MIN_PX, rowWidth * 0.4) : SWIPE_MIN_PX;
  if (Math.abs(dx) < min || Math.abs(dx) < 2 * Math.abs(dy)) return null;
  const left = dx < 0;
  return left !== rtl ? 'toStart' : 'toEnd';
}
