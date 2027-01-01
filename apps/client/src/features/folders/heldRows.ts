// SPDX-License-Identifier: AGPL-3.0-only
// New mail in Primary that a pinned folder can still take (P26.21, docs/product/folders.md). A message without its headers matches no filter
// yet, so the store counts it to Primary, and it would leave again half a second later. While Primary is on the screen such a row waits
// for its headers, in the list and in the number, at most `HOLD_MS` after this screen first saw it; then it shows in any case. Only what
// comes in above everything shown waits, and only into a mailbox that knows what it has: never the first page, an older one, or a new
// device that fills. `heldRows` is the rule, `PrimaryHold` keeps its state between the reads of the list and of the numbers. Its limit is a
// timer of its own: no row depends on a further read.
// List and number come from two reads, in any order, and each can know of mail the other does not. So the number is not the one that was
// counted: it is the unread rows that are shown, and from the count only what the list does not reach (P26.23, `PrimaryHold.number`).
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { couldTake, readFilter } from '../../store/folderFilter';
import type { Arrival, Arrivals, BoxCounts } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import type { MessagePager, PagerState } from '../../store/mailbox';
import type { UserFolderView } from '../../store/userFolders';

/** [PROPOSED] */
export const HOLD_MS = 1000;

/** A message in the list or in the number of Primary. */
export interface HoldRow {
  readonly messageId: string;
  readonly accountId: string;
  readonly receivedAt: string;
  readonly size: number;
  /** Its headers are on their way, and the user did not put it here. */
  readonly waits: boolean;
}
export type HoldFilter = Pick<UserFolderView, 'definition' | 'pausedAt'>;
type Place = Pick<HoldRow, 'receivedAt' | 'messageId'>;

/** What the screen knows from before. */
export interface HoldState {
  /** Messages that were shown: they never wait again. */
  readonly shown: ReadonlySet<string>;
  /** When each message that waits was first seen (ms). */
  readonly since: ReadonlyMap<string, number>;
  /** The newest message shown; null = nothing was there. */
  readonly top: Place | null;
}

const above = (a: Place, b: Place | null) => b === null || a.receivedAt > b.receivedAt || (a.receivedAt === b.receivedAt && a.messageId > b.messageId);

/**
 * Which of `rows` wait, and what is known then. `live`: the mailboxes whose new mail is new. `pinned`: the filters of the pinned
 * folders. A message in `since` that is not in `rows` stays there.
 */
export function heldRows(rows: readonly HoldRow[], was: HoldState, live: ReadonlySet<string>, pinned: readonly HoldFilter[], now: number): { held: ReadonlySet<string>; state: HoldState } {
  const definitions = pinned.flatMap((f) => {
    const definition = readFilter(f.definition)?.definition;
    return definition ? [{ definition, pausedAt: f.pausedAt }] : [];
  });
  const held = new Set<string>();
  const shown = new Set(was.shown);
  const since = new Map(was.since);
  let { top } = was;
  for (const m of rows) {
    if (shown.has(m.messageId)) continue;
    const first = since.get(m.messageId) ?? (above(m, was.top) && live.has(m.accountId) ? now : -Infinity);
    if (m.waits && now - first < HOLD_MS && definitions.some((f) => couldTake(f.definition, m, f.pausedAt))) {
      held.add(m.messageId);
      since.set(m.messageId, first);
      continue;
    }
    since.delete(m.messageId);
    shown.add(m.messageId);
    if (above(m, top)) top = m;
  }
  return { held, state: { shown, since, top } };
}

const NOTHING: HoldState = { shown: new Set(), since: new Map(), top: null };
const NONE: ReadonlySet<string> = new Set();
const NO_ARRIVALS: Arrivals = { mail: [], from: null, live: [] };

const rowOf = (m: StoredMessage): HoldRow => ({
  messageId: m.messageId, accountId: m.accountId, receivedAt: m.receivedAt, size: m.size,
  waits: m.envelope === null && m.envelopeMissing !== true && m.userFolders?.byHand !== true,
});

export interface HeldList {
  /** The list without the rows that wait. */
  readonly state: PagerState;
  readonly held: ReadonlySet<string>;
  /** The number of Primary that goes with the list; null = none was read. */
  readonly unread: number | null;
}

/** One list of Primary, from its first page on. */
export class PrimaryHold {
  private state = NOTHING;
  private arrivals = NO_ARRIVALS;
  private primaryUnread: number | null = null;
  private pinned: readonly HoldFilter[] = [];
  private live = NONE;
  /** The first page is there. */
  private ready = false;
  private now: HeldList;
  private read: PagerState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();
  private endPager: (() => void) | null = null;

  /** `accountId`: the list has the mail of this mailbox only; the number is always that of all. */
  constructor(private readonly pager: MessagePager, private readonly accountId: string | null = null) {
    this.read = pager.snapshot();
    this.now = { state: this.read, held: NONE, unread: null };
    this.look();
  }

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    this.endPager ??= this.pager.subscribe(() => this.tell());
    this.arm();
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size > 0) return;
      this.endPager?.();
      this.endPager = null;
      clearTimeout(this.timer);
    };
  };

  readonly snapshot = (): HeldList => {
    if (this.read !== this.pager.snapshot()) this.look();
    return this.now;
  };

  /** The filters of the pinned folders changed. */
  pins(pinned: readonly HoldFilter[]): void {
    this.pinned = pinned;
    this.look();
    this.tell();
  }

  /** A count was read. Called right before its numbers are set, whose render takes both: told alone, an old number would show for a moment. */
  counted({ arrivals, primaryUnread }: Pick<BoxCounts, 'arrivals' | 'primaryUnread'>): void {
    if (!arrivals) return;
    this.arrivals = arrivals;
    this.primaryUnread = primaryUnread;
    // what came with the end of a first sync is not new, whichever read has it first
    const old = arrivals.mail.filter((m) => m.waits && !this.live.has(m.accountId) && !this.state.since.has(m.messageId)).map((m) => m.messageId);
    if (old.length > 0) this.state = { ...this.state, shown: new Set([...this.state.shown, ...old]) };
    this.look();
    this.live = new Set(arrivals.live);
  }

  private look(): void {
    const read = this.pager.snapshot();
    const { items } = read;
    const now = Date.now();
    this.read = read;
    const first = !this.ready;
    this.ready ||= items.length > 0 || (!read.loading && !read.error && !read.hasMore);
    // what only the count knows and the list does not reach waits by the same rule
    const beyond = this.arrivals.mail.filter((m) => !this.reached(read, m));
    let held = NONE;
    if (this.ready) {
      const r = heldRows([...items.map(rowOf), ...beyond.filter((m) => m.waits)], this.state, first ? NONE : this.live, this.pinned, now);
      this.state = { ...r.state, since: new Map([...r.state.since].filter(([id]) => r.held.has(id))) };
      held = r.held.size === 0 ? NONE : r.held;
    }
    this.show(read, held, this.number(read, held, beyond));
    this.arm();
  }

  /** Whether the list would have this message, if it was in Primary when the list was read. */
  private reached(read: PagerState, m: Pick<Arrival, 'accountId' | 'receivedAt' | 'messageId'>): boolean {
    if (this.accountId !== null && m.accountId !== this.accountId) return false;
    const last = read.items.at(-1);
    return !read.hasMore || last === undefined || !above(last, m);
  }

  /**
   * The unread of Primary that goes with the rows. As far down as the count names its messages one by one, those of the list are
   * counted from the list itself: a message only the count knows has no row yet, or none any more. The rest is the count's.
   */
  private number(read: PagerState, held: ReadonlySet<string>, beyond: readonly Arrival[]): number | null {
    const { mail, from } = this.arrivals;
    if (this.primaryUnread === null || !this.ready) return this.primaryUnread;
    const top = read.items[0];
    // the list is further behind than the count names messages (a device that fills): it is read again right now
    if (this.now.unread !== null && from !== null && beyond.length < mail.length && (!top || top.receivedAt < from)) return this.now.unread;
    return this.primaryUnread - mail.filter((m) => m.unread).length + beyond.filter((m) => m.unread && !held.has(m.messageId)).length
      + read.items.filter((m) => !m.flags.seen && (from === null || m.receivedAt >= from) && !held.has(m.messageId)).length;
  }

  /** Keeps the objects that say the same: a list that did not change is not drawn. */
  private show(read: PagerState, held: ReadonlySet<string>, unread: number | null): void {
    const { now } = this;
    const same = held.size === now.held.size && [...held].every((id) => now.held.has(id));
    const kept = held.size === 0 ? read.items : read.items.filter((m) => !held.has(m.messageId));
    const items = kept.length === read.items.length ? read.items
      : kept.length === now.state.items.length && kept.every((m, i) => m === now.state.items[i]) ? now.state.items : kept;
    const state = items === read.items ? read : { ...read, items };
    if (same && state === now.state && unread === now.unread) return;
    this.now = { state, held: same ? now.held : held, unread };
  }

  private arm(): void {
    clearTimeout(this.timer);
    const ends = [...this.state.since.values()];
    if (ends.length === 0) return;
    this.timer = setTimeout(() => {
      this.look();
      this.tell();
    }, Math.max(0, Math.min(...ends) + HOLD_MS - Date.now()));
  }

  private tell(): void {
    for (const fn of this.listeners) fn();
  }
}

const never = () => () => undefined;

/** The list as it is shown, and the number of Primary that goes with it. `pager`: any list; only that of Primary holds something back. */
export function useHeldRows(pager: MessagePager, primary: boolean, accountId: string | null, own: readonly UserFolderView[] | null) {
  /** What the last count said, for a list that begins after it. */
  const last = useRef<BoxCounts | undefined>(undefined);
  const now = useRef<PrimaryHold | null>(null);
  const hold = useMemo(() => (primary ? new PrimaryHold(pager, accountId) : null), [primary, pager, accountId]);
  const filters = JSON.stringify((own ?? []).filter((f) => f.pinPosition !== null && f.filtered).map(({ definition, pausedAt }) => ({ definition, pausedAt })));
  useEffect(() => {
    now.current = hold;
    if (last.current) hold?.counted(last.current);
    return () => {
      now.current = null;
    };
  }, [hold]);
  useEffect(() => hold?.pins(JSON.parse(filters) as HoldFilter[]), [hold, filters]);
  const list = useSyncExternalStore(hold?.subscribe ?? never, hold?.snapshot ?? nothingHeld);
  const plain = useSyncExternalStore(pager.subscribe, pager.snapshot);
  const counted = useCallback((counts: BoxCounts) => {
    last.current = counts;
    now.current?.counted(counts);
  }, []);
  /** Something waits: a count decides soon whether it leaves. */
  const waits = useCallback(() => (now.current?.snapshot().held.size ?? 0) > 0, []);
  return { state: list?.state ?? plain, held: list?.held ?? NONE, unread: list?.unread ?? null, counted, waits };
}
const nothingHeld = () => null;
