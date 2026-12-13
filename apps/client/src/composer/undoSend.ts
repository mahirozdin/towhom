// SPDX-License-Identifier: AGPL-3.0-only
// Undo Send (P12.02, docs/product/ux.md "Mail actions and undo"): a pre-submission delay of 5–30 s, configurable per
// device, not a recall after the provider accepted the message. The hold itself is stored with the queued draft
// (store `queueSend(…, holdMs)`; no dispatcher claims it earlier), so it survives closing the composer and restarts.

/** Device setting holding the window in seconds. */
export const UNDO_SEND_SETTING = 'compose.undoSendSeconds';
export const UNDO_SEND_MIN_S = 5;
export const UNDO_SEND_MAX_S = 30;
/** Window when the user has not chosen one. */
export const UNDO_SEND_DEFAULT_S = 10;
/** Choices the composer offers. */
export const UNDO_SEND_CHOICES: readonly number[] = [5, 10, 20, 30];

/** The stored setting as a window in seconds: a whole number within 5–30, else the default. */
export function undoSendSeconds(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return UNDO_SEND_DEFAULT_S;
  return Math.min(Math.max(Math.round(v), UNDO_SEND_MIN_S), UNDO_SEND_MAX_S);
}

/** Whole seconds left of a hold ending at `until` (ms since epoch); 0 once over. */
export function secondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}
