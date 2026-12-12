// SPDX-License-Identifier: AGPL-3.0-only
// Custom smart box order (P10.05, UX-07 "drag reorder"; docs/product/smart-boxes.md "Users can hide, reorder and
// rename boxes"). The order is the user's view preference on this device: the sealed local setting `smart_boxes.order`
// holds box IDs. It never reaches the provider and changes no box (I-07).
export const BOX_ORDER_SETTING = 'smart_boxes.order';

/** The stored order as box IDs; anything else (absent, malformed) is no order. */
export function readBoxOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const v of value) if (typeof v === 'string' && v !== '') seen.add(v);
  return [...seen];
}

/**
 * The boxes in the user's order: boxes named in `order` first, in that order; boxes the order does not name yet (new,
 * or made on another device) after them in the server's order. IDs of boxes that no longer exist are ignored.
 */
export function orderBoxes<T extends { id: string }>(boxes: readonly T[], order: readonly string[]): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  const known = boxes.filter((b) => rank.has(b.id)).sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  return [...known, ...boxes.filter((b) => !rank.has(b.id))];
}

/** Moves box `id` to position `to` (clamped); an unknown ID leaves the order as it is. */
export function moveBox(ids: readonly string[], id: string, to: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const next = ids.filter((x) => x !== id);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, id);
  return next;
}

/** Contract limits (box-definition.v1): name ≤ 80, label ≤ 300 characters (code points). */
export const NAME_MAX = 80;
export const DESCRIPTION_MAX = 300;

/** What the user types: a box name and the natural-language description the decision model scores. */
export interface BoxInput {
  name: string;
  description: string;
}

export type BoxInputProblem = 'name_empty' | 'name_too_long' | 'description_empty' | 'description_too_long';

const length = (s: string) => [...s].length;

/** The problems of a typed name + description (trimmed); empty = acceptable to send. */
export function checkBoxInput(input: BoxInput): BoxInputProblem[] {
  const name = length(input.name.trim());
  const description = length(input.description.trim());
  const out: BoxInputProblem[] = [];
  if (name === 0) out.push('name_empty');
  else if (name > NAME_MAX) out.push('name_too_long');
  if (description === 0) out.push('description_empty');
  else if (description > DESCRIPTION_MAX) out.push('description_too_long');
  return out;
}
