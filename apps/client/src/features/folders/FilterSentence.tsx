// SPDX-License-Identifier: AGPL-3.0-only
// A filter as one sentence (P25.08; docs/product/folders.md "The filter"). It is built from parts, words and values, and never read
// back from a joined text: a value is always drawn as plain text, whatever it holds. The words come from the locale, where each
// template says where its values stand; in Turkish the case endings stay on "adresi" and "hesabı".
import { Fragment, type ReactNode } from 'react';
import type { Locale, MessageKey } from '../../i18n';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { FILTER_FIELDS, type FolderDefinition, type Row, type Sender, type SenderEntry, type Window, isEmpty } from '../../store/folderFilter';
import type { Entry } from '../../store/folderOperations';
import { formatSize } from '../mail/formatSize';

export interface SentencePart {
  readonly value: boolean;
  readonly text: string;
}
/** What the words need: the language, and how an account is called (undefined = not the user's any more). */
export interface SentenceWords {
  readonly t: Translate;
  readonly locale: Locale;
  accountName(id: string): string | undefined;
}

const words = (text: string): SentencePart[] => (text === '' ? [] : [{ value: false, text }]);
const value = (text: string): SentencePart[] => [{ value: true, text }];

/** The template of a text with parts in the places of its placeholders. */
export function fillParts(template: string, places: Readonly<Record<string, readonly SentencePart[]>>): SentencePart[] {
  return template.split(/(\{\w+\})/).flatMap((piece) => places[/^\{(\w+)\}$/.exec(piece)?.[1] ?? ''] ?? words(piece));
}

const joined = (all: readonly (readonly SentencePart[])[], between: string) => all.flatMap((p, i) => (i === 0 ? p : [...words(between), ...p]));

/** Values a sentence names before it counts the rest. */
const NAMED = 4;

/** "a, b or c". */
function listed(w: SentenceWords, all: readonly (readonly SentencePart[])[]): SentencePart[] {
  const last = all.at(-1) ?? [];
  return all.length < 2 ? [...last] : [...joined(all.slice(0, -1), ', '), ...words(` ${w.t('folders.join.or')} `), ...last];
}

/** "a, b or c"; many of them, or those after the first `most`, end with their number. */
function anyOf(w: SentenceWords, values: readonly string[], most = values.length > NAMED + 1 ? NAMED : values.length): SentencePart[] {
  const named = values.slice(0, most);
  const all = named.map(value);
  if (named.length < values.length) all.push(words(w.t('folders.sentence.more', { count: values.length - named.length })));
  return listed(w, all);
}

export const dateOf = (iso: string, locale: Locale) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));

/** The condition with its time, if it has one. */
function timed(w: SentenceWords, condition: readonly SentencePart[], { after, before }: Window): SentencePart[] {
  const date = (iso: string | undefined) => words(iso === undefined ? '' : dateOf(iso, w.locale));
  if (after === undefined && before === undefined) return [...condition];
  const key: MessageKey = after === undefined ? 'folders.sentence.until' : before === undefined ? 'folders.sentence.since' : 'folders.sentence.between';
  return fillParts(w.t(key), { condition, date: date(after ?? before), end: date(before) });
}

/** One condition: "from a or b". */
export function conditionParts(w: SentenceWords, r: Row): SentencePart[] {
  const { t } = w;
  if (!FILTER_FIELDS.includes(r.field)) return words(t('folders.sentence.unknown'));
  switch (r.field) {
    case 'from':
    case 'to_cc':
      return fillParts(t(`folders.sentence.${r.field}`), { values: anyOf(w, r.any.map((s) => s.value)) });
    case 'subject':
      return fillParts(t('folders.sentence.subject'), { values: anyOf(w, r.any.map((word) => t('folders.sentence.word', { word }))) });
    case 'account':
      return fillParts(t('folders.sentence.account'), { values: anyOf(w, r.any.map((id) => w.accountName(id) ?? t('folders.value.accountGone'))) });
    case 'has_attachment':
      return words(t(r.is ? 'folders.sentence.attachment' : 'folders.sentence.noAttachment'));
    case 'size':
      return fillParts(t('folders.sentence.size'), { values: value(formatSize(r.larger_than, w.locale)) });
  }
}

/** Senders of a list, those of one time together. */
function senderParts(w: SentenceWords, entries: readonly (Sender & Window)[]): SentencePart[][] {
  const times = new Map<string, (Sender & Window)[]>();
  for (const e of entries) times.set(`${e.after} ${e.before}`, [...(times.get(`${e.after} ${e.before}`) ?? []), e]);
  return [...times.values()].map((list) => timed(w, conditionParts(w, { field: 'from', any: list }), list[0] ?? {}));
}

/** One entry of a filter, for a question about it; nothing = it was removed. */
export function entryParts(w: SentenceWords, entries: readonly Entry[]): SentencePart[] {
  const and = ` ${w.t('folders.join.and')} `;
  const one = (e: Entry): SentencePart[] => {
    if ('sender' in e) return timed(w, conditionParts(w, { field: 'from', any: [e.sender] }), e.sender);
    if ('card' in e) return timed(w, joined(e.card.rows.map((r) => conditionParts(w, r)), and), e.card);
    const except = 'except_sender' in e ? timed(w, conditionParts(w, { field: 'from', any: [e.except_sender] }), e.except_sender) : timed(w, conditionParts(w, e.except_row), e.except_row);
    return fillParts(w.t('folders.preview.whyExcept'), { why: except });
  };
  return entries.length === 0 ? words(w.t('folders.conflict.removed')) : joined(entries.map(one), `; ${w.t('folders.join.orElse')} `);
}

/** The whole filter. */
export function sentenceParts(w: SentenceWords, d: FolderDefinition): SentencePart[] {
  const { t, locale } = w;
  const cards = d.cards.filter((c) => !isEmpty(c)).map((c) => timed(w, joined((c.rows as readonly Row[] | undefined ?? []).map((r) => conditionParts(w, r)), ` ${t('folders.join.and')} `), c));
  const groups = joined([...cards, ...senderParts(w, d.senders)], `; ${t('folders.join.orElse')} `);
  const except = joined([...senderParts(w, d.except.senders), ...d.except.rows.map((r) => timed(w, conditionParts(w, r), r))], ` ${t('folders.join.or')} `);
  if (groups.length === 0 && except.length === 0) return words(t('folders.filter.none'));
  const all = fillParts(t(groups.length === 0 ? 'folders.sentence.exceptOnly' : except.length === 0 ? 'folders.sentence' : 'folders.sentence.except'), { groups, except });
  const [first, ...rest] = all;
  // a value keeps its own letters, also at the beginning
  return first && !first.value ? [{ ...first, text: first.text.charAt(0).toLocaleUpperCase(locale) + first.text.slice(1) }, ...rest] : all;
}

// ── The line under a folder's title (P26.16) ───────────────────────────────────────────────────────────────────────
// It begins with the field and leaves out whole parts, each with its number, until it fits; FilterLine.tsx measures.

interface Condition { readonly row: Row; readonly window: Window }
interface Group { readonly rows: readonly Row[]; readonly window: Window }

/** Senders of a list, those of one time as one condition. */
function byTime(entries: readonly SenderEntry[]): Condition[] {
  const times = new Map<string, SenderEntry[]>();
  for (const e of entries) times.set(`${e.after} ${e.before}`, [...(times.get(`${e.after} ${e.before}`) ?? []), e]);
  return [...times.values()].map((any) => ({ row: { field: 'from', any }, window: any[0] ?? {} }));
}

function partsOf(d: FolderDefinition): { groups: Group[]; except: Condition[] } {
  const cards = d.cards.filter((c) => !isEmpty(c)).map((c) => ({ rows: c.rows as readonly Row[] | undefined ?? [], window: c }));
  return {
    groups: [...cards, ...byTime(d.senders).map(({ row, window }) => ({ rows: [row], window }))],
    except: [...byTime(d.except.senders), ...d.except.rows.map((row) => ({ row, window: row }))],
  };
}

/** Values a row names; 1 where there is nothing to leave out. */
const valuesOf = (r: Row) => ('any' in r && Array.isArray(r.any) ? Math.max(1, r.any.length) : 1);
const sum = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);

/** How many each of them still names after `left` values went: always one of those that name most, the last one first. */
function named(counts: readonly number[], left: number): number[] {
  let most = Math.max(1, ...counts);
  for (;;) {
    const those = counts.filter((n) => n >= most).length;
    if (most === 1 || left < those) break;
    left -= those;
    most--;
  }
  const out = counts.map((n) => Math.min(n, most));
  for (let i = out.length - 1; i >= 0 && left > 0; i--) if (most > 1 && out[i] === most) { out[i] = most - 1; left--; }
  return out;
}

/** The numbers of what can go: values, groups after the first, the exception, conditions of the first group after its first, and what is left of the groups. */
function toLeave({ groups, except }: ReturnType<typeof partsOf>): Leaves {
  const counts = [...groups.flatMap((g) => g.rows), ...except.map((e) => e.row)].map(valuesOf);
  const [first] = groups;
  const alone = groups.length === 1 && first?.rows.length === 1 && except.length === 0 && first.window.after === undefined && first.window.before === undefined;
  return [sum(counts) - counts.length, Math.max(0, groups.length - 1), except.length > (groups.length > 0 ? 0 : 1) ? 1 : 0, Math.max(0, (first?.rows.length ?? 0) - 1), first && !alone ? 1 : 0];
}
type Leaves = [values: number, groups: number, except: number, rows: number, rest: number];

/** How many lengths the line of a filter has: `lineParts` takes 0 (everything) to one less. */
export const lineSteps = (d: FolderDefinition): number => 1 + sum(toLeave(partsOf(d)));

/** The line of a filter after `step` whole parts were left out. Every group and the exception are seen in some form at every step. */
export function lineParts(w: SentenceWords, d: FolderDefinition, step: number): SentencePart[] {
  const { t, locale } = w;
  const has = partsOf(d);
  const { groups, except } = has;
  if (groups.length === 0 && except.length === 0) return words(t('folders.filter.none'));
  let left = Math.max(0, step);
  const [noValues, noGroups, noExcept, noRows, noRest] = toLeave(has).map((n) => {
    const now = Math.min(n, left);
    left -= now;
    return now;
  }) as Leaves;
  const counts = named([...groups.flatMap((g) => g.rows), ...except.map((e) => e.row)].map(valuesOf), noValues);
  let at = 0;
  const and = ` ${t('folders.join.and')} `;
  const more = (key: 'conditions' | 'groups', n: number) => (n === 0 ? [] : [words(t(`folders.line.${key}`, { count: n }))]);
  const condition = (r: Row, bare = false): SentencePart[] => {
    const most = counts[at++] ?? 1;
    if (!FILTER_FIELDS.includes(r.field)) return words(t('folders.line.unknown'));
    if (r.field === 'has_attachment') return words(t(r.is ? 'folders.line.attachment' : 'folders.line.noAttachment'));
    if (r.field === 'size') return fillParts(t('folders.line.size'), { size: value(formatSize(r.larger_than, locale)) });
    const texts = r.field === 'subject' ? r.any.map((word) => t('folders.sentence.word', { word }))
      : r.field === 'account' ? r.any.map((id) => w.accountName(id) ?? t('folders.value.accountGone')) : r.any.map((s) => s.value);
    const values = anyOf(w, texts, most);
    return bare && (r.field === 'from' || r.field === 'subject') ? values : fillParts(t(`folders.line.${r.field}`), { values });
  };
  const during = (parts: readonly SentencePart[], { after, before }: Window): SentencePart[] => {
    if (after === undefined && before === undefined) return [...parts];
    const key = after === undefined ? 'folders.line.until' : before === undefined ? 'folders.line.since' : 'folders.line.between';
    return [...parts, ...words(` (${t(key, { date: dateOf(after ?? before ?? '', locale), end: dateOf(before ?? after ?? '', locale) })})`)];
  };
  // every row is read, so that the numbers of the later ones are theirs
  const all = groups.map((g, i) => {
    const rows = g.rows.map((r) => condition(r));
    const out = i === 0 ? noRows : 0;
    return during(joined([...rows.slice(0, rows.length - out), ...more('conditions', out)], and), g.window);
  });
  // the last resort of a narrow line with the largest text: numbers only
  const shown = noRest > 0 ? words(groups.length > 1 ? t('folders.line.groupCount', { count: groups.length }) : t('folders.line.conditionCount', { count: groups[0]?.rows.length ?? 0 }))
    : joined([joined(all.slice(0, all.length - noGroups), `; ${t('folders.join.orElse')} `), ...more('groups', noGroups)].filter((p) => p.length > 0), and);
  if (except.length === 0) return shown;
  const last = noExcept > 0 ? words(t('folders.line.exceptCount', { count: except.length }))
    : fillParts(t('folders.line.except'), { values: listed(w, except.map((e) => during(condition(e.row, true), e.window))) });
  return joined([shown, last].filter((p) => p.length > 0), ' · ');
}

export const partsText = (parts: readonly SentencePart[]) => parts.map((p) => p.text).join('');

/** A value that may go on in the next line after "@", "." and "-"; inside a label only when that label alone is wider than the line (P26.17). */
export function Breakable({ text }: { text: string }): ReactNode {
  return (text.match(/[^@.-]*[@.-]+|[^@.-]+/g) ?? []).map((piece, i) => <Fragment key={i}>{i > 0 ? <wbr /> : null}{piece}</Fragment>);
}

/** `whole`: its values have no places to break, because they are numbers or stand on one line that is cut. */
export function Parts({ of, whole = false }: { of: readonly SentencePart[]; whole?: boolean }): ReactNode {
  return of.map((p, i) => (p.value ? <b key={i} dir="auto">{whole ? p.text : <Breakable text={p.text} />}</b> : <span key={i}>{p.text}</span>));
}

/** `unseen`: only screen readers have it, because the rows under it say the same (P26.17). */
export function FilterSentence({ definition, accountName, unseen = false }: { definition: FolderDefinition; accountName(id: string): string | undefined; unseen?: boolean }) {
  const t = useT();
  const locale = useLocale();
  return <p className={`filter-sentence${unseen ? ' visually-hidden' : ''}`} aria-live="polite"><Parts of={sentenceParts({ t, locale, accountName }, definition)} /></p>;
}
