// SPDX-License-Identifier: AGPL-3.0-only
// A menu that is narrowed by typing: a combobox over a listbox. The focus stays in the field; the arrow keys move the
// active option and Enter takes it.
import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';
import { filterByText } from '../../i18n/match';
import { useBack } from '../back';
import { Icon, type IconShape } from '../Icon';
import { useFocusReturn, usePressOutside } from './layer';
import { type MenuPlacement, placementClass } from './Menu';

export interface SearchOption {
  key: string;
  label: string;
  keywords?: readonly string[];
  hint?: string;
  icon?: IconShape;
  /** Hooks for tests, on the option. */
  data?: Readonly<Record<`data-${string}`, string>>;
}

export interface SearchMenuProps {
  open: boolean;
  onClose(): void;
  /** The button that opened it: it gets the focus back. */
  opener: RefObject<HTMLElement | null>;
  label: string;
  placeholder: string;
  /** Shown when nothing matches. */
  empty: string;
  options: readonly SearchOption[];
  /** Called after `onClose` with the key of the chosen option. */
  onSelect(key: string): void;
  placement?: MenuPlacement;
}

export function SearchMenu({ open, ...panel }: SearchMenuProps) {
  return open ? <SearchPanel {...panel} /> : null;
}

function SearchPanel({ onClose, opener, label, placeholder, empty, options, onSelect, placement = 'start' }: Omit<SearchMenuProps, 'open'>) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const shown = filterByText(options, query);
  const index = Math.min(active, shown.length - 1);
  const optionId = (i: number) => `${id}-option-${i}`;
  useFocusReturn(panel, opener);
  usePressOutside(panel, opener, onClose);
  useBack(true, onClose);
  useLayoutEffect(() => field.current?.focus(), []);

  const choose = (option: SearchOption | undefined) => {
    if (!option) return;
    onClose();
    onSelect(option.key);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return; // the keys belong to the input method
    const go = (to: number) => {
      e.preventDefault();
      if (shown.length === 0) return;
      const next = (to + shown.length) % shown.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
    };
    if (e.key === 'ArrowDown') go(index + 1);
    else if (e.key === 'ArrowUp') go(index - 1);
    else if (e.key === 'Enter') {
      e.preventDefault();
      choose(shown[index]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') {
      opener.current?.focus();
      onClose();
    }
  };

  return (
    <div ref={panel} className={`menu menu-search${placementClass(placement)}`} data-menu-open="">
      <input ref={field} type="text" role="combobox" className="input" value={query} dir="auto" autoComplete="off" placeholder={placeholder}
        aria-label={label} aria-expanded={shown.length > 0} aria-controls={`${id}-list`} aria-autocomplete="list"
        {...(index >= 0 ? { 'aria-activedescendant': optionId(index) } : {})}
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }} onKeyDown={onKeyDown} />
      <ul id={`${id}-list`} role="listbox" aria-label={label}>
        {shown.map((o, i) => (
          // the mouse picks here; the keyboard drives the list from the field (aria-activedescendant)
          <li key={o.key} id={optionId(i)} role="option" aria-selected={i === index} className="menu-item" data-option={o.key} {...o.data}
            onMouseDown={(e) => e.preventDefault()} onClick={() => choose(o)}>
            {o.icon ? <Icon of={o.icon} /> : null}
            <span className="menu-text" dir="auto" title={o.label}>{o.label}{o.hint ? <small>{o.hint}</small> : null}</span>
          </li>
        ))}
      </ul>
      {shown.length === 0 ? <p className="menu-empty" role="status">{empty}</p> : null}
    </div>
  );
}
