// SPDX-License-Identifier: AGPL-3.0-only
// A filter as one sentence (P25.08; docs/product/folders.md "The filter"). It is built from parts, words and values, and never read
// back from a joined text: a value is always drawn as plain text, whatever it holds. The words come from the locale, where each
// template says where its values stand; in Turkish the case endings stay on "adresi" and "hesabı".
import type { ReactNode } from 'react';
import type { Locale, MessageKey } from '../../i18n';
import { type Translate, useLocale, useT } from '../../i18n/I18nProvider';
import { FILTER_FIELDS, type FolderDefinition, type Row, type Sender, type Window, isEmpty } from '../../store/folderFilter';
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

/** "a, b or c"; many of them end with their number. */
function anyOf(w: SentenceWords, values: readonly string[]): SentencePart[] {
  const named = values.length > NAMED + 1 ? values.slice(0, NAMED) : values;
  const all = named.map(value);
  if (named.length < values.length) all.push(words(w.t('folders.sentence.more', { count: values.length - named.length })));
  const last = all.pop() ?? [];
  return all.length === 0 ? last : [...joined(all, ', '), ...words(` ${w.t('folders.join.or')} `), ...last];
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

export const partsText = (parts: readonly SentencePart[]) => parts.map((p) => p.text).join('');

export function Parts({ of }: { of: readonly SentencePart[] }): ReactNode {
  return of.map((p, i) => (p.value ? <b key={i} dir="auto">{p.text}</b> : <span key={i}>{p.text}</span>));
}

export function FilterSentence({ definition, accountName }: { definition: FolderDefinition; accountName(id: string): string | undefined }) {
  const t = useT();
  const locale = useLocale();
  return <p className="filter-sentence" aria-live="polite"><Parts of={sentenceParts({ t, locale, accountName }, definition)} /></p>;
}
