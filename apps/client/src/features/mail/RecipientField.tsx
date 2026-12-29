// SPDX-License-Identifier: AGPL-3.0-only
// To, Cc and Bcc (P22.05b, UX-04): a chip for every finished recipient and an input for the one being typed. The model stays
// the field's text (`data-value` of the row): the chips are read from it, and a comma, a semicolon, Enter, Tab, a paste or
// leaving the field finishes what is typed. `Name <address>` becomes the address alone, its name stays on the chip; any other
// text stays as typed and is a red chip, which goes back into the input when it is pressed. Backspace in the empty input
// goes to the last chip and a second one removes it; the arrow keys walk the chips.
// Suggestions (P21.12): an ARIA combobox over the people of this device's mail. The arrow keys choose, Enter, Tab or a click
// inserts the address and the focus stays; Escape or leaving the field closes the list.
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '../../design/controls/Avatar';
import { Icon } from '../../design/Icon';
import { x as cross } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';
import {
  type RecipientIndex, allRecipients, openField, readRecipient, shownName, splitRecipients, suggestRecipients, withRecipient,
} from '../../composer/recipients';
import { sanitizePlainPaste } from '../../composer/paste';

export interface RecipientFieldProps {
  /** Which row it is. */
  field: 'to' | 'cc' | 'bcc';
  id: string;
  label: string;
  value: string;
  readOnly: boolean;
  onChange(value: string): void;
  /** The people to suggest, whose names the chips show; empty = none (yet). */
  people: readonly RecipientIndex[];
  /** The field took the focus: the people are needed soon. */
  onNeeded?: (() => void) | undefined;
  /** Names typed with an address in this composer, by the address in small letters. */
  names: ReadonlyMap<string, string>;
  onName(address: string, name: string): void;
  /** The links at the end of the row. */
  children?: ReactNode;
}

const NOTHING_TYPED = { value: '', rest: '' };

export function RecipientField({ field, id, label, value, readOnly, onChange, people, onNeeded, names, onName, children }: RecipientFieldProps) {
  const t = useT();
  const row = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // What is being typed, for the text it belongs to: with any other text (a restored draft, an insert) nothing is.
  const [typed, setTyped] = useState(NOTHING_TYPED);
  const rest = !readOnly && typed.value === value ? typed.rest : '';
  const head = value.slice(0, value.length - rest.length);
  const known = useMemo(() => new Map(people.map(({ person }) => [person.address.toLowerCase(), person.name])), [people]);
  const chips = useMemo(() => allRecipients(head).map((text) => {
    const { address, name } = readRecipient(text);
    if (address === null) return { text, shown: text, whole: text, invalid: true };
    const called = name || names.get(address.toLowerCase()) || shownName(known.get(address.toLowerCase()) ?? '', address);
    return { text, shown: called || address, whole: called ? `${called} <${address}>` : address, invalid: false };
  }), [head, names, known]);
  const put = (before: string, next: string): string => {
    const all = before + next;
    setTyped({ value: all, rest: next });
    if (all !== value) onChange(all);
    return all;
  };
  /** `finished` after the recipients before it, `next` still being typed. */
  const add = (finished: readonly string[], next: string): string => {
    let before = head;
    for (const text of finished) {
      const r = readRecipient(text);
      if (r.address !== null && r.name !== '') onName(r.address, r.name);
      before = openField(before) + r.text;
    }
    return put(next === '' ? before : openField(before), next);
  };
  const finish = () => {
    if (rest.trim() !== '') add(allRecipients(rest), '');
    else if (rest !== '') put(head, '');
  };
  const type = (text: string): string => {
    const { done, rest: next } = splitRecipients(text);
    return add(done, done.length > 0 || text.trim() === '' ? next.trimStart() : next);
  };

  const [asked, setAsked] = useState<string | null>(null);
  const [chosen, setChosen] = useState(-1);
  const found = !readOnly && asked === value ? suggestRecipients(people, value) : [];
  const open = found.length > 0;
  const at = Math.min(chosen, found.length - 1);
  const listId = `${id}-suggestions`;
  const close = () => {
    setAsked(null);
    setChosen(-1);
  };
  // the arrow keys leave the focus in the field, so the browser scrolls to nothing by itself
  useEffect(() => {
    if (open && at >= 0) document.getElementById(`${listId}-${at}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, at, listId]);
  const insert = (address: string) => {
    close();
    put(withRecipient(value, address), '');
  };

  const chipAt = (i: number) => row.current?.querySelectorAll<HTMLElement>('.chip-name')[i];
  const without = (i: number) => chips.filter((_, k) => k !== i).map((c) => c.text).join(', ');
  const remove = (i: number) => {
    put(without(i) === '' || rest === '' ? without(i) : openField(without(i)), rest);
    input.current?.focus();
  };
  /** A wrong recipient is typed on. */
  const edit = (i: number) => {
    const before = without(i);
    put(before === '' ? '' : openField(before), chips[i]?.text ?? '');
    input.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const pick = open ? found[at] : undefined;
    const el = e.currentTarget;
    if (open && e.key === 'ArrowDown') setChosen(at + 1 === found.length ? 0 : at + 1);
    else if (open && e.key === 'ArrowUp') setChosen(at <= 0 ? found.length - 1 : at - 1);
    else if (open && e.key === 'Escape') close();
    else if (pick && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey))) insert(pick.address);
    else if (e.key === 'Enter') { // never sends: the next recipient follows
      close();
      finish();
    } else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && el.value === '' && chips.length > 0 && !readOnly) chipAt(chips.length - 1)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onChipKey = (e: KeyboardEvent<HTMLElement>, i: number) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const rtl = getComputedStyle(e.currentTarget).direction === 'rtl';
    const back = rtl ? 'ArrowRight' : 'ArrowLeft';
    const on = rtl ? 'ArrowLeft' : 'ArrowRight';
    if ((e.key === 'Backspace' || e.key === 'Delete') && !readOnly) remove(i);
    else if (e.key === back) chipAt(Math.max(0, i - 1))?.focus();
    else if (e.key === on) (chipAt(i + 1) ?? input.current)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div ref={row} className="composer-row" data-field={field} data-value={value} {...(chips.some((c) => c.invalid) ? { 'data-invalid': 'true' } : {})}>
      <label htmlFor={id}>{label}</label>
      <div className="chips">
        {chips.map((c, i) => (
          <span key={`${i} ${c.text}`} className="chip" {...(c.invalid ? { 'data-invalid': 'true' } : {})}>
            <button type="button" tabIndex={-1} className="chip-name" dir="auto" title={c.whole} aria-label={c.invalid ? t('mail.compose.chip.invalid', { recipient: c.whole }) : c.whole}
              onKeyDown={(e) => onChipKey(e, i)} onClick={c.invalid && !readOnly ? () => edit(i) : undefined}>{c.shown}</button>
            {readOnly ? null : (
              <button type="button" tabIndex={-1} className="chip-remove" data-action="remove-recipient" aria-label={t('mail.compose.chip.remove', { recipient: c.whole })} onClick={() => remove(i)}><Icon of={cross} small /></button>
            )}
          </span>
        ))}
        <input ref={input} id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false} dir="auto"
          role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId}
          {...(open && at >= 0 ? { 'aria-activedescendant': `${listId}-${at}` } : {})}
          value={rest} readOnly={readOnly} onKeyDown={onKeyDown} onFocus={onNeeded}
          onBlur={(e) => {
            close();
            // another window took the focus: the user comes back to what is half typed
            if (document.activeElement !== e.currentTarget) finish();
          }}
          onPaste={(e) => {
            if (readOnly) return;
            const el = e.currentTarget;
            const pasted = sanitizePlainPaste(e.clipboardData.getData('text/plain'));
            if (pasted.trim() === '') return;
            e.preventDefault();
            close();
            const text = el.value.slice(0, el.selectionStart ?? 0) + pasted + el.value.slice(el.selectionEnd ?? 0);
            const all = allRecipients(text);
            // a piece of an address is typed on; whole ones are finished
            const last = all.at(-1);
            if (last !== undefined && readRecipient(last).address === null) add(all.slice(0, -1), last);
            else add(all, '');
          }}
          onCompositionEnd={(e) => setAsked(type(e.currentTarget.value))}
          onChange={(e) => {
            const text = e.currentTarget.value;
            setChosen(-1);
            if ((e.nativeEvent as InputEvent).isComposing) {
              put(text === '' ? head : openField(head), text);
              setAsked(null);
              return;
            }
            setAsked(type(text));
          }} />
        <ul id={listId} role="listbox" aria-label={t('mail.compose.suggestions', { field: label })} className="recipient-suggestions" hidden={!open}>
          {found.map((p, i) => (
            <li key={p.address} id={`${listId}-${i}`} role="option" aria-selected={i === at} data-address={p.address}
              onMouseDown={(e) => e.preventDefault()} onClick={() => insert(p.address)}>
              <Avatar name={p.name || p.address} small />
              <span className="recipient-text">
                {p.name ? <span className="recipient-name" dir="auto">{p.name}</span> : null}
                <span className="recipient-address" dir="ltr">{p.address}</span>
              </span>
            </li>
          ))}
        </ul>
        <span aria-live="polite" className="visually-hidden" {...(open ? { 'data-suggestions': found.length } : {})}>
          {open ? t('mail.compose.suggestionsCount', { count: found.length }) : ''}
        </span>
      </div>
      {children}
    </div>
  );
}
