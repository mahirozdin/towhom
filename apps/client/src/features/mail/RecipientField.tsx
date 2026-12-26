// SPDX-License-Identifier: AGPL-3.0-only
// To, Cc and Bcc with suggestions (P21.12, UX-04): an ARIA combobox over the people of this device's mail. The arrow keys
// choose, Enter, Tab or a click inserts the address and the focus stays; Escape or leaving the field closes the list.
// Without a chosen row every key does what it does in a plain field.
import { type KeyboardEvent, type ReactNode, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import { suggestRecipients, withRecipient, type RecipientIndex } from '../../composer/recipients';

export interface RecipientFieldProps {
  /** Which row it is. */
  field: 'to' | 'cc' | 'bcc';
  id: string;
  label: string;
  value: string;
  readOnly: boolean;
  onChange(value: string): void;
  /** The people to suggest; empty = none (yet). */
  people: readonly RecipientIndex[];
  /** The field took the focus: the people are needed soon. */
  onNeeded?: (() => void) | undefined;
  /** The links at the end of the row. */
  children?: ReactNode;
}

export function RecipientField({ field, id, label, value, readOnly, onChange, people, onNeeded, children }: RecipientFieldProps) {
  const t = useT();
  // the text the list was opened for: any other text (a restored draft, an insert) shows none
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
  const insert = (address: string) => {
    close();
    onChange(withRecipient(value, address));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!open || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const pick = found[at];
    if (e.key === 'ArrowDown') setChosen(at + 1 === found.length ? 0 : at + 1);
    else if (e.key === 'ArrowUp') setChosen(at <= 0 ? found.length - 1 : at - 1);
    else if (e.key === 'Escape') close();
    else if (pick && (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey))) insert(pick.address);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <div className="composer-row" data-field={field}>
      <label htmlFor={id}>{label}</label>
      <div className="recipient-field">
        <input id={id} type="text" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false}
          role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId}
          {...(open && at >= 0 ? { 'aria-activedescendant': `${listId}-${at}` } : {})}
          value={value} readOnly={readOnly} onKeyDown={onKeyDown} onFocus={onNeeded} onBlur={close}
          onChange={(e) => {
            const v = e.currentTarget.value;
            setAsked(v);
            setChosen(-1);
            onChange(v);
          }} />
        <ul id={listId} role="listbox" aria-label={t('mail.compose.suggestions', { field: label })} className="recipient-suggestions" hidden={!open}>
          {found.map((p, i) => (
            <li key={p.address} id={`${listId}-${i}`} role="option" aria-selected={i === at} data-address={p.address}
              onMouseDown={(e) => e.preventDefault()} onClick={() => insert(p.address)}>
              {p.name ? <span className="recipient-name" dir="auto">{p.name}</span> : null}
              <span className="recipient-address" dir="ltr">{p.address}</span>
            </li>
          ))}
        </ul>
        <span aria-live="polite" className="visually-hidden" {...(open ? { 'data-suggestions': found.length } : {})}>
          {open ? t(found.length === 1 ? 'mail.compose.suggestionsOne' : 'mail.compose.suggestionsCount', { count: found.length }) : ''}
        </span>
      </div>
      {children}
    </div>
  );
}
