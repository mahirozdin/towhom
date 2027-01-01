// SPDX-License-Identifier: AGPL-3.0-only
// The values of one condition (P25.08): each stands with its own remove button, and a field takes more of them. Enter, a comma, a
// paste or leaving the field turns text into values; Backspace in the empty field takes the last one away. What cannot be a value
// stays in the field with the reason. The recipients of a message work the same way (composer/RecipientField.tsx).
import { createContext, use, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { sanitizePlainPaste } from '../../composer/paste';
import { Icon } from '../../design/Icon';
import { x as cross } from '../../design/icons/entry';
import { plus } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS, type Window } from '../../store/folderFilter';
import type { DraftRow, Taken } from './filterDraft';
import { Breakable, dateOf } from './FilterSentence';

const EXAMPLE = 'firma.example';

export interface TypedField {
  readonly typed: string;
  readonly adding: boolean;
  /** Turns the text into values, as Enter does; only while the field is on the screen. */
  take(): Taken;
}
/**
 * What stands in the open fields, by row: the editor can change its frame without losing it (P25.09), and Save takes it (P26.13). The
 * field of a row that was removed or asks for something else now leaves its text here: only rows of the draft count.
 */
export type TypedFields = Map<string, TypedField>;
export const TypedContext = createContext<TypedFields | null>(null);

/** Brings a field and the reason why it was refused into view: the reason first, because the field counts where not both have room. */
export function showRefusal(field: Element): void {
  const at = field.closest('.filter-question') ?? field;
  const reason = field.closest('.filter-row, .field')?.querySelector('.field-error');
  reason?.scrollIntoView?.({ block: 'nearest' });
  at.scrollIntoView?.({ block: 'nearest' });
}

/** When the entry counts, or null for always. */
export function useTime(): (w: Window) => string | null {
  const t = useT();
  const locale = useLocale();
  return ({ after, before }) => {
    const all = [...(after === undefined ? [] : [t('folders.since', { date: dateOf(after, locale) })]), ...(before === undefined ? [] : [t('folders.until', { date: dateOf(before, locale) })])];
    return all.length === 0 ? null : all.join(', ');
  };
}

export function ValueChip({ text, time = null, except, added = false, onRemove }: { text: string; time?: string | null; except: boolean; added?: boolean; onRemove(): void }) {
  const t = useT();
  return (
    <span className="value-chip" {...(except ? { 'data-except': '' } : {})} {...(added ? { 'data-new': '' } : {})}>
      <span className="value-text"><span dir="auto"><Breakable text={text} /></span>{time ? <small>{time}</small> : null}</span>
      <button type="button" className="value-remove" data-action="remove-value" aria-label={t('folders.remove.value', { value: text })} onClick={onRemove}><Icon of={cross} small /></button>
    </span>
  );
}

export interface ValueInputProps {
  row: DraftRow;
  except: boolean;
  /** The value came in this session. */
  added(value: string): boolean;
  /** The word that stands after the values in this language. */
  after?: string;
  /** Why the row cannot be saved, for the eye and the screen reader. */
  error: string | undefined;
  errorId: string;
  /** Reads the text and keeps its values; what it could not take comes back. */
  onText(text: string): Taken;
  onRemove(index: number): void;
}

export function ValueInput({ row, except, added, after, error, errorId, onText, onRemove }: ValueInputProps) {
  const t = useT();
  const timeOf = useTime();
  const input = useRef<HTMLInputElement>(null);
  const held = use(TypedContext);
  const [typed, setTyped] = useState(() => held?.get(row.key)?.typed ?? '');
  const [why, setWhy] = useState<Taken['why']>(null);
  const [adding, setAdding] = useState(() => held?.get(row.key)?.adding ?? false);
  const isSenders = row.field === 'from' || row.field === 'to_cc';
  const values = isSenders ? row.senders.map((s) => ({ key: `${s.value} ${s.after} ${s.before}`, text: s.value, time: timeOf(s) })) : row.texts.map((text) => ({ key: text, text, time: null }));
  const open = adding || values.length === 0 || typed !== '';
  const take = (text: string): Taken => {
    const taken = onText(text);
    setTyped(taken.left);
    setWhy(taken.why);
    return taken;
  };
  /** Takes it while the user is in the field: a reason is in view at once. */
  const takeHere = (text: string) => {
    flushSync(() => take(text));
    if (input.current?.matches('[aria-invalid="true"]')) showRefusal(input.current);
  };
  useLayoutEffect(() => {
    held?.set(row.key, { typed, adding, take() {
      const taken = take(typed);
      if (taken.left === '' && document.activeElement !== input.current) setAdding(false);
      return taken;
    } });
  });
  const remove = (index: number) => {
    onRemove(index);
    setAdding(true); // the field takes the focus of the button that goes
    queueMicrotask(() => input.current?.focus());
  };
  const said = why === 'sender' ? t('folders.wrong.sender', { example: EXAMPLE }) : why === 'text' ? t('folders.wrong.text')
    : why === 'full' ? t('folders.wrong.full', { limit: FOLDER_LIMITS.max_senders }) : why === 'values' ? t('folders.wrong.values', { limit: FOLDER_LIMITS.max_values }) : error;
  const label = t(`folders.field.${row.field}`);
  return (
    <>
      {values.map((v, i) => (
        <span key={v.key} className="value-group">
          {i > 0 ? <span className="filter-word">{t('folders.join.or')}</span> : null}
          <ValueChip text={v.text} time={v.time} except={except} added={added(v.text)} onRemove={() => remove(i)} />
        </span>
      ))}
      {after && values.length > 0 ? <span className="filter-word">{after}</span> : null}
      {open ? (
        <input ref={input} type="text" className="input value-input" data-value-input={row.key} dir="auto" autoComplete="off" autoCapitalize="none" spellCheck={false}
          {...(isSenders ? { inputMode: 'email' as const } : {})} aria-label={label} placeholder={t(isSenders ? 'folders.value.from' : 'folders.value.subject')} value={typed}
          {...(said ? { 'aria-invalid': true, 'aria-describedby': errorId } : {})}
          onFocus={() => setAdding(true)}
          onBlur={(e) => {
            if (document.activeElement === e.currentTarget) return; // another window took the focus
            const left = typed.trim() === '' ? '' : take(typed).left;
            if (left === '') {
              setTyped('');
              setAdding(false);
            }
          }}
          onPaste={(e) => {
            const at = e.currentTarget;
            const pasted = sanitizePlainPaste(e.clipboardData.getData('text/plain'));
            if (!/[,;\n]|\S\s+\S+@/.test(pasted.trim()) && !/[<@/]/.test(pasted)) return; // a word is typed on
            e.preventDefault();
            takeHere(at.value.slice(0, at.selectionStart ?? 0) + pasted + at.value.slice(at.selectionEnd ?? 0));
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
            if (e.key === 'Enter') takeHere(typed); // never saves: the next value follows
            else if (e.key === 'Backspace' && e.currentTarget.value === '' && values.length > 0) onRemove(values.length - 1);
            else return;
            e.preventDefault();
          }}
          onChange={(e) => {
            const text = e.currentTarget.value;
            setWhy(null);
            // a name in front of an address may have a comma: `"Yılmaz, Ayşe" <…`
            const ends = isSenders ? /[,;]\s*$/.test(text) && (text.match(/"/g)?.length ?? 0) % 2 === 0 : text.includes(',');
            if (ends && !(e.nativeEvent as InputEvent).isComposing) takeHere(text.replace(/[,;]\s*$/, ''));
            else setTyped(text);
          }} />
      ) : (
        <button type="button" className="filter-add" data-action="add-value" onClick={() => {
          setAdding(true);
          queueMicrotask(() => input.current?.focus());
        }}><Icon of={plus} small />{t('folders.add.or')}</button>
      )}
      {said ? <p className="field-error filter-wrong" id={errorId} role="alert">{said}</p> : null}
    </>
  );
}
