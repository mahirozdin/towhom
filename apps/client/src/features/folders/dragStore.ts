// SPDX-License-Identifier: AGPL-3.0-only
// What is dragged with the mouse, and where it would land (P26.08, docs/development/folders/p26-primary-strip-drag.md). There is one drag at a
// time, so it lies here and in no component: the targets, the dragged rows and the card read it, each only what concerns it, and the mail
// screen does not render while the pointer moves. The place of the pointer is no state: one frame reads it, finds the target under it,
// scrolls the sidebar near its edges and moves the card.
import { useSyncExternalStore } from 'react';
import type { StoredMessage } from '../../store/localStore';

/** What a drop on a target would do. `off`: nothing, and the reason is said; `none`: it is no target now. */
export type DropVerdict = { readonly state: 'on' } | { readonly state: 'off'; readonly reason: string } | { readonly state: 'none' };

/** Where a target stands: the same folder can be in the sidebar and in the strip, and only one of them is under the pointer. */
export type DropPlace = 'tree' | 'strip' | 'more';
export type SortList = 'tree' | 'strip';

export interface MailDrag {
  readonly kind: 'mail';
  /** As they were when the drag began: what arrives or leaves meanwhile changes nothing of it. */
  readonly messages: readonly StoredMessage[];
  judge(target: string): DropVerdict;
}
export interface SortDrag {
  readonly kind: 'sort';
  readonly list: SortList;
  readonly folderId: string;
  /** The new place among all, from 1, beside another folder; null = it would stay where it is. */
  place(beside: string, after: boolean): number | null;
}
export type Drag = MailDrag | SortDrag;

/** What a gesture on a row drags, and what a drop on a target, or on another place in the list, does. */
export type DragPlan = { readonly drag: MailDrag; onTarget(target: string): void } | { readonly drag: SortDrag; onPlace(place: number): void };

interface Over { readonly target: string; readonly place: DropPlace; readonly verdict: Exclude<DropVerdict, { state: 'none' }> | null }
interface Line { readonly beside: string; readonly after: boolean }
export interface DragState {
  readonly drag: Drag | null;
  /** `target` is MORE while the pointer rests on "{n} more". */
  readonly over: Over | null;
  readonly line: Line | null;
}

/** "{n} more" of the strip. */
export const MORE = 'more';
const NOTHING: DragState = { drag: null, over: null, line: null };
let state = NOTHING;
const listeners = new Set<() => void>();
function show(next: DragState): void {
  state = next;
  for (const tell of [...listeners]) tell();
}
const subscribe = (tell: () => void) => {
  listeners.add(tell);
  return () => void listeners.delete(tell);
};

/** Also where a component is only written as text (tests). */
const useStore = <T>(read: () => T): T => useSyncExternalStore(subscribe, read, read);

export const useDrag = (): DragState => useStore(() => state);
/** The look of a target; null = no messages are dragged, or it is none of their targets. */
export const useDrop = (target: string | null, place: DropPlace): 'on' | 'off' | 'over' | null => useStore(() => {
  if (target === null || state.drag?.kind !== 'mail') return null;
  const { state: is } = state.drag.judge(target);
  return is === 'none' ? null : is === 'on' && state.over?.target === target && state.over.place === place ? 'over' : is;
});
/** Whether this message is dragged. */
export const useDragged = (messageId: string): boolean =>
  useStore(() => state.drag?.kind === 'mail' && state.drag.messages.some((m) => m.messageId === messageId));
/** The part of a folder in the sorting of its list: it is dragged, or the line stands before or after it. */
export const useSorted = (folderId: string, list: SortList): 'dragged' | 'before' | 'after' | null => useStore(() => {
  if (state.drag?.kind !== 'sort' || state.drag.list !== list) return null;
  return state.drag.folderId === folderId ? 'dragged' : state.line?.beside === folderId ? (state.line.after ? 'after' : 'before') : null;
});

/** What an element says of itself, so that the pointer finds it. */
export const dropProps = (target: string | null, place: DropPlace, drop: 'on' | 'off' | 'over' | null) =>
  (target === null ? {} : { 'data-drop-target': target, 'data-drop-place': place, ...(drop === null ? {} : { 'data-drop': drop }) });

/** The card follows the pointer: called with its place at once and whenever it changed. */
type Follow = (x: number, y: number) => void;
let follow: Follow | null = null;
let point = { x: 0, y: 0 };
export function followPointer(f: Follow): () => void {
  follow = f;
  f(point.x, point.y);
  return () => {
    if (follow === f) follow = null;
  };
}

/** Within so many px of its upper and lower edge, and as far beyond it, the sidebar scrolls [PROPOSED], and at most so many px in a frame. */
const EDGE_PX = 40;
const STEP_PX = 14;
/** So near the edge of the window counts as beyond the sidebar, where nothing lies below or above it. */
const WINDOW_PX = 4;
const modal = () => document.querySelector('[aria-modal="true"]') !== null;

function overAt(drag: MailDrag, at: Element | null): Over | null {
  if (at?.closest('[data-drop-more]')) return { target: MORE, place: 'strip', verdict: null };
  const el = at?.closest<HTMLElement>('[data-drop-target]');
  const { dropTarget: target, dropPlace: place } = el?.dataset ?? {};
  if (target === undefined || place === undefined) return null;
  const verdict = drag.judge(target);
  return verdict.state === 'none' ? null : { target, place: place as DropPlace, verdict };
}

function lineAt(drag: SortDrag, at: Element | null, { x, y }: { x: number; y: number }): Line | null {
  const el = at?.closest<HTMLElement>(`[data-sort="${drag.list}"]`);
  const beside = el?.dataset['sortId'];
  if (!el || beside === undefined) return null;
  const box = el.getBoundingClientRect();
  const past = x > box.left + box.width / 2;
  const after = drag.list === 'tree' ? y > box.top + box.height / 2 : past !== (getComputedStyle(el).direction === 'rtl');
  return drag.place(beside, after) === null ? null : { beside, after };
}

/** What a drop would count for now: the row of a target, or the one beside which a folder is put. */
function targetAt(drag: Drag): Element | null {
  const at = document.elementFromPoint(point.x, point.y);
  if (drag.kind === 'mail') return overAt(drag, at) && at ? at.closest('[data-drop-target]') : null;
  return lineAt(drag, at, point) && at ? at.closest('[data-sort]') : null;
}

/**
 * Scrolls the sidebar when the pointer is near its edge or a little beyond it; says whether it moved. A target that is whole in view stands
 * still under the pointer (P26.14): the list goes on over no target, over one that the edge cuts, and beyond the edge.
 */
function scrollNear(drag: Drag): boolean {
  if (drag.kind === 'sort' && drag.list === 'strip') return false;
  const box = document.querySelector<HTMLElement>('.sidebar-scroll');
  const r = box?.getBoundingClientRect();
  if (!box || !r || point.x < r.left || point.x > r.right || point.y < r.top - EDGE_PX || point.y > r.bottom + EDGE_PX) return false;
  const [up, down] = [r.top + EDGE_PX - point.y, point.y - (r.bottom - EDGE_PX)];
  const by = Math.max(up, down);
  if (by <= 0) return false;
  if (point.y >= Math.max(r.top, WINDOW_PX) && point.y <= Math.min(r.bottom, window.innerHeight - WINDOW_PX)) {
    const row = targetAt(drag)?.getBoundingClientRect();
    // half a pixel is no cut: rows stand between pixels
    if (row && (up > down ? row.top >= r.top - 0.5 : row.bottom <= r.bottom + 0.5)) return false;
  }
  const before = box.scrollTop;
  box.scrollTop += Math.ceil(Math.min(1, by / EDGE_PX) * STEP_PX) * (up > down ? -1 : 1);
  return box.scrollTop !== before;
}

export interface DragSession {
  move(x: number, y: number): void;
  /** Lets go there; what is under the pointer now counts, not what was a frame ago. */
  drop(x: number, y: number): void;
  cancel(): void;
  /** Judges the targets again, once more is known of these messages. */
  judge(messages: MailDrag['messages'], judge: MailDrag['judge']): void;
}

/** Begins a drag; null while a dialog is open. `onCancel`: it ended without a drop by something other than the pointer. */
export function startDrag(plan: DragPlan, x: number, y: number, onCancel: () => void): DragSession | null {
  if (modal()) return null;
  session?.cancel();
  let frame = 0;
  /** The pointer moved since the last frame. */
  let moved = false;
  const root = document.documentElement;
  const find = () => {
    const { drag } = state;
    if (!drag) return;
    const at = document.elementFromPoint(point.x, point.y);
    if (drag.kind === 'mail') {
      const over = overAt(drag, at);
      const was = state.over;
      if (over?.target !== was?.target || over?.place !== was?.place || JSON.stringify(over?.verdict) !== JSON.stringify(was?.verdict)) show({ ...state, over });
    } else {
      const line = lineAt(drag, at, point);
      if (line?.beside !== state.line?.beside || line?.after !== state.line?.after) show({ ...state, line });
    }
  };
  const tick = () => {
    frame = 0;
    moved = false;
    if (!state.drag) return;
    follow?.(point.x, point.y);
    const scrolled = scrollNear(state.drag);
    find();
    if (scrolled) again();
  };
  const again = () => {
    if (frame === 0) frame = requestAnimationFrame(tick);
  };
  const end = () => {
    cancelAnimationFrame(frame);
    for (const [type, f] of ways) window.removeEventListener(type, f, true);
    changes.disconnect();
    delete root.dataset['dragging'];
    if (session === mine) session = null;
  };
  /** The targets and the card go after what the drop did: the rows leave first. */
  const clear = () => setTimeout(() => {
    if (session === null) show(NOTHING);
  });
  const cancel = () => {
    if (session !== mine) return;
    end();
    show(NOTHING);
    onCancel();
  };
  const onKey = (e: Event) => {
    const key = e as KeyboardEvent;
    // before every other listener: Escape takes nothing else away, and no key acts on what is dragged
    e.stopImmediatePropagation();
    if (!key.ctrlKey && !key.metaKey && !key.altKey) e.preventDefault();
    if (key.key === 'Escape') cancel();
  };
  const ways: readonly (readonly [string, (e: Event) => void])[] = [['keydown', onKey], ['blur', (e) => {
    if (!(e.target instanceof Node)) cancel(); // the window's own, not that of a field
  }], ['scroll', again]];
  // a dialog that opens ends it; whatever else changes may have put something else under the pointer
  const changes = new MutationObserver(() => {
    if (modal()) cancel();
    else again();
  });
  const mine: DragSession = {
    move(toX, toY) {
      point = { x: toX, y: toY };
      moved = true;
      again();
    },
    drop(toX, toY) {
      point = { x: toX, y: toY };
      const at = document.elementFromPoint(toX, toY);
      if ('onTarget' in plan) {
        const over = overAt(state.drag?.kind === 'mail' ? state.drag : plan.drag, at);
        end();
        clear();
        if (over?.verdict?.state === 'on') plan.onTarget(over.target);
      } else {
        // the line that is seen counts, also when the order under the pointer changed in this moment
        const line = moved ? lineAt(plan.drag, at, point) : state.line;
        const place = line && at?.closest(`[data-sort="${plan.drag.list}"]`) ? plan.drag.place(line.beside, line.after) : null;
        end();
        clear();
        if (place !== null) plan.onPlace(place);
      }
    },
    cancel,
    judge(messages, judge) {
      if (session !== mine || state.drag?.kind !== 'mail' || state.drag.messages !== messages) return;
      show({ ...state, drag: { ...state.drag, judge } });
      again();
    },
  };
  session = mine;
  point = { x, y };
  document.getSelection()?.removeAllRanges();
  root.dataset['dragging'] = plan.drag.kind;
  for (const [type, f] of ways) window.addEventListener(type, f, true);
  changes.observe(document.body, { subtree: true, childList: true });
  show({ drag: plan.drag, over: null, line: null });
  again();
  return mine;
}
let session: DragSession | null = null;
/** The drag that is on, for what is learned of its messages after it began. */
export const currentDrag = (): DragSession | null => session;
