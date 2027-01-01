// SPDX-License-Identifier: AGPL-3.0-only
// The unsaved filter of the editor (P25.08; docs/product/folders.md "The filter"): cards of rows as they stand on the screen, and the
// definition they mean. The sender list of the contract is a card with only "From" rows; it becomes a card when a second field
// joins it, and a card that loses its other rows goes back to the list. So no `sender_only_card` leaves this file.
// "Also apply to earlier mail" off: before T the filter says what it said, from T on what stands here (P25.01 "Dates"): a new
// entry starts at T, one that is gone or changed ends there. An entry that had ended before goes for good when it is removed; when it
// is changed it stays, because it says nothing about new mail. A sender of a list has no ID, so its row remembers it (`held`):
// the same address typed anew does not bring a removed entry back (P25.11), and removing that one does not take away an entry the row
// has from before (`had`, P25.15).
// No clock: the times come from the caller.
import { newDraftId } from '../../composer/draftId';
import { allRecipients } from '../../composer/recipients';
import {
  type Card, type ExceptRow, type FolderDefinition, type Row, type Sender, type SenderEntry, type Window,
  EMPTY_DEFINITION, FOLDER_LIMITS, covers, definitionText, isEmpty, overlaps, sameSender, senderOf, takesSender, validateDefinition, wholeSecond, windowOf,
} from '../../store/folderFilter';
import { foldText } from '../../store/searchText';

export type FilterField = Row['field'];

/** One condition, finished or not. Only the values of its field count. */
export interface DraftRow {
  readonly key: string;
  readonly field: FilterField;
  /** From, To or Cc. An entry of the sender list or under "Except" has its own time. */
  readonly senders: readonly SenderEntry[];
  /** Words of the subject, or IDs of accounts. */
  readonly texts: readonly string[];
  readonly attachment: boolean;
  /** Null: nothing that is a size was typed. */
  readonly bytes: number | null;
  /** The ID of a row under "Except". */
  readonly id: string;
  readonly window: Window;
  /** Senders of a saved list that this row stands for by a value of its own. They go with that value. */
  readonly held?: readonly SenderEntry[];
  /** Those it stood for before it, or a row of its card, asked for something else. They go with the row or its card, never with a value. */
  readonly had?: readonly SenderEntry[];
}
/** Rows joined by "and". */
export interface DraftCard {
  readonly key: string;
  /** Its ID as a card; the sender list has none until it becomes one. */
  readonly id: string;
  readonly window: Window;
  readonly rows: readonly DraftRow[];
}
export interface FilterDraft {
  /** The filter this session started from. */
  readonly base: FolderDefinition;
  readonly cards: readonly DraftCard[];
  readonly except: readonly DraftRow[];
  /** "Also apply to earlier mail". */
  readonly earlier: boolean;
}

const ALWAYS: Window = {};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hasSenders = (field: FilterField) => field === 'from' || field === 'to_cc';
const isList = (card: DraftCard) => card.rows.every((r) => r.field === 'from');
export const isFilled = (r: DraftRow) => (hasSenders(r.field) ? r.senders.length > 0 : r.field === 'size' ? r.bytes !== null : r.field === 'has_attachment' || r.texts.length > 0);

const row = (field: FilterField, id: string, over: Partial<DraftRow> = {}): DraftRow =>
  ({ key: id, field, senders: [], texts: [], attachment: true, bytes: null, id, window: ALWAYS, ...over });
const timeOf = (w: Window): Window => windowOf(w.after, w.before);

function read(r: Row, id: string, window: Window): DraftRow {
  switch (r.field) {
    case 'from':
    case 'to_cc':
      return row(r.field, id, { window, senders: r.any });
    case 'subject':
    case 'account':
      return row(r.field, id, { window, texts: r.any });
    case 'has_attachment':
      return row(r.field, id, { window, attachment: r.is });
    case 'size':
      return row(r.field, id, { window, bytes: r.larger_than });
  }
}

/** One empty "From" row: what a filter without conditions shows. It can be saved. */
const blank = (id: string = newDraftId()): DraftCard => ({ key: id, id, window: ALWAYS, rows: [row('from', `${id}/0`)] });
/** The filter lets nothing in, and nothing was begun but the empty row. */
export const isBlank = (d: FilterDraft) => d.cards.length === 1 && d.cards[0]?.rows.length === 1 && !!d.cards[0].rows[0] && d.cards[0].rows[0].field === 'from' && !isFilled(d.cards[0].rows[0]);

/** The filter as it stands in the editor: the cards, then the sender list, as the sentence has them. Only for one that is `editable`: what is not known here would be lost. */
export function draftOf(definition: FolderDefinition, base: FolderDefinition = definition, newId: () => string = newDraftId): FilterDraft {
  // edits that were saved before have no rows, so here the address decides, also in a condition the base does not have
  const heldIn = (was: readonly SenderEntry[], now: readonly SenderEntry[]) => was.filter((e) => now.some((o) => sameSender(o, e) && overlaps(o, e)));
  const named = (r: DraftRow, was: readonly SenderEntry[]): DraftRow => ({ ...r, held: was.filter((e) => r.senders.some((o) => sameSender(o, e))) });
  const list = definition.senders.length === 0 ? [] : [{ ...blank(newId()), rows: [row('from', newId(), { senders: definition.senders, held: heldIn(base.senders, definition.senders) })] }];
  const cards = [...definition.cards.map((c): DraftCard => {
    const isNew = !base.cards.some((o) => o.id === c.id);
    return { key: c.id, id: c.id, window: timeOf(c), rows: c.rows.map((r, i) => read(r, `${c.id}/${i}`, ALWAYS)).map((r) => (isNew ? named(r, base.senders) : r)) };
  }), ...list];
  const { senders, rows } = definition.except;
  return {
    base, earlier: true,
    cards: cards.length > 0 ? cards : [blank(newId())],
    except: [
      ...(senders.length > 0 ? [row('from', newId(), { senders, held: heldIn(base.except.senders, senders) })] : []),
      ...rows.map((r) => read(r, r.id, timeOf(r))).map((r) => (base.except.rows.some((o) => o.id === r.id) ? r : named(r, base.except.senders))),
    ],
  };
}

const heldOf = (rows: readonly DraftRow[]) => rows.flatMap((r) => [...(r.held ?? []), ...(r.had ?? [])]);
const withHad = (r: DraftRow, more: readonly SenderEntry[]): DraftRow => (more.length === 0 ? r : { ...r, had: [...(r.had ?? []), ...more.filter((e) => !r.had?.includes(e))] });
/** Senders the first row of a card stands for as well, whatever its values are. */
const holding = (c: DraftCard, more: readonly SenderEntry[]): DraftCard => ({ ...c, rows: c.rows.map((r, i) => (i === 0 ? withHad(r, more) : r)) });

/** The draft with another definition in its place. Every condition goes on standing for the senders it stood for: it is found by its ID or, for those of a list, in the list, never by an address that another condition has too. Lists that become one row keep which of them a value stood for, and which the row had before (P25.15). */
export function redraft(d: FilterDraft, definition: FolderDefinition): FilterDraft {
  const next = draftOf(definition, d.base);
  const names = (list: readonly SenderEntry[], e: SenderEntry) => list.some((o) => sameSender(o, e) && overlaps(o, e));
  // of a list: not those the other definition took out
  const inList = (r: DraftRow, was: readonly DraftRow[]): DraftRow => ({
    ...r, held: was.flatMap((o) => (o.held ?? []).filter((e) => names(r.senders, e) || !names(o.senders, e))), had: was.flatMap((o) => o.had ?? []),
  });
  const listed = d.cards.filter(isList).flatMap((c) => c.rows);
  const known = new Set(d.cards.map((c) => c.id));
  let cards = next.cards.map((c): DraftCard => ({ ...c, rows: c.rows.map((r) => ({ ...r, held: [] })) }));
  for (const card of d.cards.filter((c) => !isList(c))) {
    // a card whose senders had their own times is one for each time now (`cardsOf`): the one that names a sender at its time stands for it
    const others = (c: DraftCard) => c.rows.filter((r) => r.field !== 'from' && isFilled(r)).map((r) => rowOf(r));
    const parts = cards.filter((c) => c.id === card.id || (!isList(c) && !known.has(c.id) && same(others(c), others(card))));
    const has = (r: DraftRow, e: SenderEntry) => r.senders.some((o) => sameSender(o, e));
    const put = (e: SenderEntry, by: DraftRow | null) => {
      const to = parts.find((c) => same(c.window, both(card.window, e)) && c.rows.some((r) => r.field === 'from' && has(r, e)))?.id ?? card.id;
      cards = cards.map((c) => {
        if (c.id !== to) return c;
        const own = by && c.rows.find((r) => r.field === by.field && has(r, e));
        return own ? { ...c, rows: c.rows.map((r) => (r.key === own.key ? { ...r, held: [...(r.held ?? []), e] } : r)) } : holding(c, [e]);
      });
    };
    for (const r of card.rows) {
      for (const e of r.held ?? []) put(e, r);
      for (const e of r.had ?? []) put(e, null);
    }
  }
  return {
    ...next,
    cards: cards.map((c) => (isList(c) ? { ...c, rows: c.rows.map((r, i) => (i === 0 ? inList(r, listed) : r)) } : c)),
    except: next.except.map((r) => {
      const own = d.except.find((o) => o.id === r.id);
      return r.field === 'from' ? inList(r, d.except.filter((o) => o.field === 'from')) : { ...r, held: own?.held ?? [], had: own?.had ?? [] };
    }),
  };
}

// ── What it means ──────────────────────────────────────────────────────────────────────────────────────────────────

const later = (a?: string, b?: string) => (a === undefined || (b !== undefined && b > a) ? b : a);
const sooner = (a?: string, b?: string) => (a === undefined || (b !== undefined && b < a) ? b : a);
/** The time both have. */
const both = (a: Window, b: Window): Window => windowOf(later(a.after, b.after), sooner(a.before, b.before));
const plain = ({ kind, value }: Sender): Sender => ({ kind, value });

/** One more entry of a list: the same value at an overlapping time is one entry with both times. */
function join(list: readonly SenderEntry[], e: SenderEntry): SenderEntry[] {
  const at = list.findIndex((o) => sameSender(o, e) && overlaps(o, e));
  const own = list[at];
  if (own === undefined) return [...list, e];
  const joined: SenderEntry = {
    ...plain(e),
    ...windowOf(own.after === undefined || e.after === undefined ? undefined : sooner(own.after, e.after), own.before === undefined || e.before === undefined ? undefined : later(own.before, e.before)),
  };
  return join(list.filter((o) => o !== own), joined);
}

/** Only one sender wrote a message: two "From" rows of a card let in whom both name. */
function inBoth(a: readonly SenderEntry[], b: readonly SenderEntry[]): SenderEntry[] {
  return a.flatMap((x) => b.flatMap((y) => {
    const closer = covers(x, y) ? y : covers(y, x) ? x : null;
    const time = both(x, y);
    return closer === null || isEmpty(time) ? [] : [{ ...plain(closer), ...time }];
  }));
}

function rowOf(r: DraftRow, senders: readonly SenderEntry[] = r.senders): Row {
  switch (r.field) {
    case 'from':
    case 'to_cc':
      return { field: r.field, any: senders.map(plain) };
    case 'subject':
    case 'account':
      return { field: r.field, any: r.texts };
    case 'has_attachment':
      return { field: r.field, is: r.attachment };
    case 'size':
      return { field: r.field, larger_than: r.bytes ?? 0 };
  }
}

/** A card has one time for all its rows: senders that had their own, because they stood in the list, get a card for each time. */
function cardsOf(card: DraftCard, rows: readonly DraftRow[], newId: () => string): Card[] {
  const from = rows.find((r) => r.field === 'from');
  const times = new Map<string, SenderEntry[]>();
  for (const e of from?.senders ?? []) {
    const key = `${e.after ?? ''} ${e.before ?? ''}`;
    times.set(key, [...(times.get(key) ?? []), e]);
  }
  const parts = from ? [...times.values()] : [[]];
  return parts.flatMap((senders, i) => {
    const time = both(card.window, senders[0] ?? ALWAYS);
    return isEmpty(time) ? [] : [{ id: i === 0 ? card.id : newId(), ...time, rows: rows.map((r) => rowOf(r, r === from ? senders : r.senders)) }];
  });
}

/** The entries of a list with only their future changed at `t`. `held`: those that were not removed. */
function sendersFrom(t: string, was: readonly SenderEntry[], now: readonly SenderEntry[], held: readonly SenderEntry[]): SenderEntry[] {
  const [past, future]: [Window, Window] = [{ before: t }, { after: t }];
  const cut = (e: SenderEntry, w: Window) => {
    const time = both(e, w);
    return isEmpty(time) ? [] : [{ ...plain(e), ...time }];
  };
  return [
    ...was.flatMap((e) => {
      if (now.some((o) => same(o, e))) return [e];
      const ended = e.before !== undefined && e.before <= t;
      return ended && !held.some((o) => same(o, e)) ? [] : cut(e, past);
    }),
    ...now.flatMap((e) => (was.some((o) => same(o, e)) ? [] : cut(e, future))),
  ];
}

/** The same for cards and rows under "Except": one that changed is split, and the part from `t` on is a new one. `kept`: the IDs that were not removed. */
function entriesFrom<T extends Window & { readonly id: string }>(t: string, was: readonly T[], now: readonly T[], kept: ReadonlySet<string>, newId: () => string): T[] {
  const at = (e: T, w: Window): T[] => {
    const time = both(e, w);
    const { after: _after, before: _before, ...rest } = e;
    void _after;
    void _before;
    return isEmpty(time) ? [] : [{ ...rest, ...time } as unknown as T];
  };
  const hasEnded = (e: T) => e.before !== undefined && e.before <= t;
  return [
    ...was.flatMap((e) => {
      const own = now.find((o) => o.id === e.id);
      if (own && same(own, e)) return [own];
      if (hasEnded(e)) return kept.has(e.id) ? [e] : [];
      return at(e, { before: t });
    }),
    ...now.flatMap((e) => {
      const old = was.find((o) => o.id === e.id);
      if (!old) return at(e, { after: t });
      return same(old, e) || hasEnded(old) ? [] : at(e, { after: t }).map((c) => ({ ...c, id: newId() }));
    }),
  ];
}

/** The definition the draft means, in the canonical form. Rows without a value are left out; `now` is T. */
export function definitionOf(d: FilterDraft, now: string, newId: () => string = newDraftId): FolderDefinition {
  let senders: SenderEntry[] = [];
  const cards: Card[] = [];
  for (const card of d.cards) {
    const rows = card.rows.filter(isFilled);
    if (rows.length === 0) continue;
    if (rows.every((r) => r.field === 'from')) {
      for (const e of rows.slice(1).reduce((list, r) => inBoth(list, r.senders), rows[0]?.senders ?? [])) {
        const time = both(e, card.window);
        if (!isEmpty(time)) senders = join(senders, { ...plain(e), ...time });
      }
    } else cards.push(...cardsOf(card, rows, newId));
  }
  const filled = d.except.filter(isFilled);
  const out = filled.filter((r) => r.field === 'from').flatMap((r) => r.senders).reduce(join, [] as SenderEntry[]);
  const rows = filled.filter((r) => r.field !== 'from').map((r): ExceptRow => ({ id: r.id, ...r.window, ...rowOf(r) }));
  const all: FolderDefinition = { version: 1, senders, cards, except: { senders: out, rows } };
  if (d.earlier) return all;
  const t = wholeSecond(now);
  const keptCards = new Set(d.cards.map((c) => c.id));
  const keptRows = new Set(d.except.map((r) => r.id));
  return {
    version: 1,
    senders: sendersFrom(t, d.base.senders, senders, heldOf(d.cards.flatMap((c) => c.rows))),
    cards: entriesFrom(t, d.base.cards, cards, keptCards, newId),
    except: { senders: sendersFrom(t, d.base.except.senders, out, heldOf(d.except)), rows: entriesFrom(t, d.base.except.rows, rows, keptRows, newId) },
  };
}

/** Something would be saved. */
export const isChanged = (d: FilterDraft, now: string) => definitionText(definitionOf({ ...d, earlier: true }, now)) !== definitionText(d.base);

// ── What is wrong with it ──────────────────────────────────────────────────────────────────────────────────────────

export type DraftProblem =
  /** The row has no value. */
  | { readonly kind: 'empty'; readonly row: string }
  /** The value stands in the filter and under "Except" at the same time, in these rows. */
  | { readonly kind: 'both'; readonly rows: readonly string[]; readonly value: string }
  | { readonly kind: 'senders' | 'size' }
  | { readonly kind: 'values' | 'account'; readonly row: string };

/** Why the draft cannot be saved, or null. */
export function problemOf(d: FilterDraft, definition: FolderDefinition, accounts: ReadonlySet<string>): DraftProblem | null {
  const rows = [...(isBlank(d) ? [] : d.cards.flatMap((c) => c.rows)), ...d.except];
  const unfinished = rows.find((r) => !isFilled(r));
  if (unfinished) return { kind: 'empty', row: unfinished.key };
  const twice = definition.except.senders.find((e) => definition.senders.some((o) => sameSender(o, e) && overlaps(o, e)));
  if (twice) {
    const has = (r: DraftRow) => r.field === 'from' && r.senders.some((s) => sameSender(s, twice));
    return { kind: 'both', value: twice.value, rows: [...d.cards.filter(isList).flatMap((c) => c.rows), ...d.except].filter(has).map((r) => r.key) };
  }
  const many = d.cards.filter((c) => !isList(c)).flatMap((c) => c.rows).concat(d.except.filter((r) => r.field !== 'from'))
    .find((r) => (hasSenders(r.field) ? r.senders : r.texts).length > FOLDER_LIMITS.max_values);
  if (many) return { kind: 'values', row: many.key };
  const lost = rows.find((r) => r.field === 'account' && r.texts.some((id) => !accounts.has(id)));
  if (lost) return { kind: 'account', row: lost.key };
  const problem = validateDefinition(definitionText(definition), accounts);
  return problem === null ? null : { kind: problem.code === 'too_many_senders' ? 'senders' : 'size' };
}

/**
 * The filter for the preview while it still has a value in both places, which no saved one can have: "Except" counts, as it does
 * between equals (P25.01 "Evaluation", 4).
 */
export function previewable(d: FolderDefinition): FolderDefinition {
  const senders = d.senders.filter((e) => !d.except.senders.some((o) => sameSender(o, e) && overlaps(o, e)));
  return senders.length === d.senders.length ? d : { ...d, senders };
}

// ── What is typed ──────────────────────────────────────────────────────────────────────────────────────────────────

/** An address or a domain from what people paste: `Name <address>`, `@domain`, a link. Null when it is neither. */
export function typedSender(text: string): Sender | null {
  const s = (/<([^<>]*)>\s*$/.exec(text)?.[1] ?? text).trim().replace(/^mailto:/i, '');
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(s)) {
    try {
      return senderOf('domain', new URL(s).hostname);
    } catch {
      return null;
    }
  }
  const domain = /^\*?@(.*)$/s.exec(s);
  return domain ? senderOf('domain', domain[1] ?? '') : senderOf(s.includes('@') ? 'address' : 'domain', s);
}

/** A text as a word of the subject, or null when nothing can be found with it. */
export const typedWord = (text: string): string | null => {
  const s = text.replace(/\s+/g, ' ').trim();
  return foldText(s) === '' || /\p{Cc}/u.test(s) ? null : s;
};

/** What a field takes of a text: the values, and what stays in the field with the reason. */
export interface Taken {
  readonly senders: readonly Sender[];
  readonly texts: readonly string[];
  readonly left: string;
  readonly why: 'sender' | 'text' | 'full' | 'values' | null;
}

const sendersIn = (d: FilterDraft) => [...d.cards.filter(isList).flatMap((c) => c.rows), ...d.except.filter((r) => r.field === 'from')].reduce((n, r) => n + r.senders.length, 0);

/** Reads what was typed or pasted into the field of a row; lists are split at commas, semicolons and lines. */
export function takeText(d: FilterDraft, key: string, text: string): Taken {
  const at = [...d.cards.flatMap((c) => c.rows.map((r) => ({ r, list: isList(c) }))), ...d.except.map((r) => ({ r, list: r.field === 'from' }))].find(({ r }) => r.key === key);
  const none: Taken = { senders: [], texts: [], left: text, why: null };
  if (!at) return none;
  const { r, list } = at;
  const wrong: string[] = [];
  const over: string[] = [];
  const room = list ? FOLDER_LIMITS.max_senders - sendersIn(d) : FOLDER_LIMITS.max_values - (hasSenders(r.field) ? r.senders : r.texts).length;
  if (hasSenders(r.field)) {
    const senders: Sender[] = [];
    // addresses that only blanks part are a list too
    const parts = allRecipients(text).flatMap((part) => (typedSender(part) === null && !part.includes('<') && part.split(/\s+/).every((p) => typedSender(p) !== null) ? part.split(/\s+/) : [part]));
    for (const part of parts) {
      const s = typedSender(part);
      if (s === null) wrong.push(part);
      else if (senders.some((o) => sameSender(o, s)) || r.senders.some((o) => sameSender(o, s) && o.before === undefined)) continue;
      else if (senders.length >= room) over.push(part);
      else senders.push(s);
    }
    return { ...none, senders, left: [...wrong, ...over].join(', '), why: over.length > 0 ? (list ? 'full' : 'values') : wrong.length > 0 ? 'sender' : null };
  }
  const texts: string[] = [];
  for (const part of text.split(/[,\n]/)) {
    if (part.trim() === '') continue;
    const w = typedWord(part);
    if (w === null) wrong.push(part);
    else if ([...texts, ...r.texts].some((o) => foldText(o) === foldText(w))) continue;
    else if (texts.length >= room) over.push(part.trim());
    else texts.push(w);
  }
  return { ...none, texts, left: [...wrong, ...over].join(', '), why: over.length > 0 ? 'values' : wrong.length > 0 ? 'text' : null };
}

// ── What the user does ─────────────────────────────────────────────────────────────────────────────────────────────

/** `id`: a new ID for what is made, from the caller. `card`: the key of a card, or null for "Except". */
export type DraftAction =
  | { readonly type: 'values'; readonly row: string; readonly senders?: readonly Sender[]; readonly texts?: readonly string[] }
  | { readonly type: 'remove'; readonly row: string; readonly index: number }
  | { readonly type: 'attachment'; readonly row: string; readonly is: boolean }
  | { readonly type: 'size'; readonly row: string; readonly bytes: number | null }
  | { readonly type: 'field'; readonly row: string; readonly field: FilterField }
  | { readonly type: 'row'; readonly card: string | null; readonly field: FilterField; readonly id: string }
  | { readonly type: 'card'; readonly field: FilterField; readonly id: string }
  | { readonly type: 'drop'; readonly row: string }
  | { readonly type: 'dropCard'; readonly card: string }
  | { readonly type: 'earlier'; readonly on: boolean }
  /** This sender does not come any more; `listed`: a message of theirs came by their address in the list. */
  | { readonly type: 'refuse'; readonly sender: Sender; readonly listed: boolean; readonly id: string }
  | { readonly type: 'replace'; readonly draft: FilterDraft };

/** A value that was in this place when the session began comes back as it was, with its time. */
const entryOf = (base: readonly SenderEntry[], s: Sender): SenderEntry => base.find((e) => sameSender(e, s) && e.before === undefined) ?? plain(s);

/** Without one value. Its sender is held no more, unless the row still names it. */
function without(r: DraftRow, index: number): DraftRow {
  if (!hasSenders(r.field)) return { ...r, texts: r.texts.toSpliced(index, 1) };
  const gone = r.senders[index];
  const senders = r.senders.toSpliced(index, 1);
  if (!gone) return r;
  const named = senders.some((o) => sameSender(o, gone));
  return { ...r, senders, held: (r.held ?? []).filter((e) => !same(e, gone) && (named || !sameSender(e, gone))) };
}

export function changeDraft(d: FilterDraft, a: DraftAction): FilterDraft {
  if (a.type === 'replace') return a.draft;
  if (a.type === 'earlier') return { ...d, earlier: a.on };
  const mapRows = (rows: readonly DraftRow[], key: string, to: (r: DraftRow) => DraftRow | null) =>
    rows.flatMap((r) => (r.key === key ? [to(r)].filter((x) => x !== null) : [r]));
  const withRow = (key: string, to: (r: DraftRow, list: readonly SenderEntry[]) => DraftRow | null): FilterDraft => {
    const cards = d.cards.map((c) => ({ ...c, rows: mapRows(c.rows, key, (r) => to(r, isList(c) ? d.base.senders : [])) })).filter((c) => c.rows.length > 0);
    return { ...d, cards: cards.length > 0 ? cards : [blank()], except: mapRows(d.except, key, (r) => to(r, r.field === 'from' ? d.base.except.senders : [])) };
  };
  switch (a.type) {
    case 'values':
      return withRow(a.row, (r, list) => ({
        ...r,
        senders: [...r.senders, ...(a.senders ?? []).filter((s) => !r.senders.some((o) => sameSender(o, s) && o.before === undefined)).map((s) => entryOf(list, s))],
        texts: [...r.texts, ...(a.texts ?? []).filter((t) => !r.texts.includes(t))],
      }));
    case 'remove':
      return withRow(a.row, (r) => without(r, a.index));
    case 'attachment':
      return withRow(a.row, (r) => ({ ...r, attachment: a.is }));
    case 'size':
      return withRow(a.row, (r) => ({ ...r, bytes: a.bytes }));
    case 'field': // people stay when the row asks for other people
      return withRow(a.row, (r) => {
        const next = row(a.field, r.id, { key: r.key, window: a.field === 'from' ? ALWAYS : r.window });
        return hasSenders(r.field) && hasSenders(a.field) ? { ...next, senders: r.senders.map(plain), held: r.held ?? [], had: r.had ?? [] } : withHad(next, heldOf([r]));
      });
    case 'row':
      return a.card === null ? { ...d, except: [...d.except, row(a.field, a.id)] }
        : { ...d, cards: d.cards.map((c) => (c.key === a.card ? { ...c, rows: [...c.rows, row(a.field, a.id)] } : c)) };
    case 'card':
      return { ...d, cards: [...(isBlank(d) ? [] : d.cards), { key: a.id, id: a.id, window: ALWAYS, rows: [row(a.field, `${a.id}/0`, isBlank(d) ? { had: heldOf(d.cards.flatMap((c) => c.rows)) } : {})] }] };
    case 'drop': { // a card that stands without the row was changed
      const card = d.cards.find((c) => c.rows.some((r) => r.key === a.row));
      const left = withRow(a.row, () => null);
      return { ...left, cards: left.cards.map((c) => (c.key === card?.key ? holding(c, heldOf(card.rows.filter((r) => r.key === a.row))) : c)) };
    }
    case 'dropCard': {
      const cards = d.cards.filter((c) => c.key !== a.card);
      return { ...d, cards: cards.length > 0 ? cards : [blank()] };
    }
    case 'refuse': {
      const less = (list: readonly SenderEntry[] = []) => list.filter((s) => !sameSender(s, a.sender));
      const left = !a.listed ? d : {
        ...d, cards: d.cards.map((c) => (isList(c) ? { ...c, rows: c.rows.map((r) => ({ ...r, senders: less(r.senders), held: less(r.held), had: less(r.had) })) } : c)),
      };
      const open = new Set(d.cards.flatMap((c) => c.rows).filter((r) => !isFilled(r)).map((r) => r.key)); // begun by the user, perhaps with a text in it
      const kept = left.cards.map((c) => (isList(c) ? { ...c, rows: c.rows.filter((r) => isFilled(r) || open.has(r.key)) } : c)).filter((c) => c.rows.length > 0);
      const next: FilterDraft = { ...left, cards: kept.length > 0 ? kept : [blank()] };
      // whom the filter can still let in, by a domain or by another condition, has to stand under "Except"
      if (!takesSender(definitionOf({ ...next, earlier: true }, ''), a.sender)) return next;
      const from = next.except.find((r) => r.field === 'from');
      if (!from) return { ...next, except: [row('from', a.id, { senders: [entryOf(d.base.except.senders, a.sender)] }), ...next.except] };
      return from.senders.some((s) => sameSender(s, a.sender) && s.before === undefined) ? next
        : { ...next, except: next.except.map((r) => (r === from ? { ...r, senders: [...r.senders, entryOf(d.base.except.senders, a.sender)] } : r)) };
    }
  }
}

/** The fields a new row can ask for: another "From" in one card, or a second "yes or no", would say nothing new. */
export function fieldsFor(rows: readonly DraftRow[], offered: readonly string[], except: boolean): FilterField[] {
  const twice: readonly FilterField[] = except ? [] : ['to_cc', 'subject'];
  return (['from', 'to_cc', 'subject', 'has_attachment', 'size', 'account'] as const)
    .filter((f) => offered.includes(f) && (twice.includes(f) || !rows.some((r) => r.field === f)));
}

export const NO_FILTER = definitionText(EMPTY_DEFINITION);
