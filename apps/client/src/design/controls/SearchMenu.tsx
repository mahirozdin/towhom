// SPDX-License-Identifier: AGPL-3.0-only
// A menu that is narrowed by typing: a combobox over a listbox. The focus stays in the field; the arrow keys move the
// active option and Enter takes it. An option that is off is found and read, but neither the arrows nor Enter reach it (P24.04). Options can
// stand in groups with a heading (P26.06). It is as high as the room at its button, at most 32rem; then the options scroll, and the field stays (P26.18).
import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from 'react';
import { filterByText } from '../../i18n/match';
import { useBack } from '../back';
import { Icon, type IconShape } from '../Icon';
import { useFocusReturn, usePlaced, usePressOutside } from './layer';
import { type MenuPlacement, opensUp, placementClass } from './Menu';

export interface SearchOption {
  key: string;
  label: string;
  keywords?: readonly string[];
  hint?: string;
  icon?: IconShape;
  /** The colour of the icon, 0 to 6 (`.folder-ink`). */
  ink?: number;
  /** The heading it stands under, as text; options of one group follow each other. `line`: a line over the heading. */
  group?: { label: string; line?: boolean };
  /** It is in the list and cannot be chosen; its hint says why. */
  disabled?: boolean;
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

function SearchPanel({ opener, onClose, placement = 'start', ...list }: Omit<SearchMenuProps, 'open'>) {
  const panel = useRef<HTMLDivElement>(null);
  useFocusReturn(panel, opener);
  usePressOutside(panel, opener, onClose);
  useBack(true, onClose);
  const place = usePlaced(panel, opener, opensUp(placement));
  return (
    <div ref={panel} className={`menu menu-search${placementClass(placement)}`} data-menu-open="">
      <SearchList {...list} takesFocus onShown={place} onClose={onClose} onTab={() => {
        opener.current?.focus();
        onClose();
      }} />
    </div>
  );
}

/** The field and its options without the menu around them: also in a sheet (P26.09). */
export function SearchList({ label, placeholder, empty, options, onSelect, onClose, onTab, onShown, takesFocus = false }: Pick<SearchMenuProps, 'label' | 'placeholder' | 'empty' | 'options' | 'onSelect' | 'onClose'> & {
  /** Omitted: Tab goes on as anywhere. */
  onTab?(): void;
  /** The number of options in view changed; before it is drawn. */
  onShown?(): void;
  takesFocus?: boolean;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const found = filterByText(options, query);
  // the groups keep their order, the closest match is first in each
  const groups = [...new Map(options.map((o) => [o.group?.label, o.group])).values()];
  const shown = groups.length < 2 ? found : groups.flatMap((g) => found.filter((o) => o.group?.label === g?.label));
  /** The options that can be chosen, by their place in the list. */
  const on = shown.flatMap((o, i) => (o.disabled ? [] : [i]));
  const at = Math.min(active, on.length - 1);
  const index = on[at] ?? -1;
  const optionId = (i: number) => `${id}-option-${i}`;
  useLayoutEffect(() => {
    if (takesFocus) field.current?.focus();
  }, [takesFocus]);

  const count = shown.length;
  useLayoutEffect(() => onShown?.(), [count, onShown]);

  const choose = (option: SearchOption | undefined) => {
    if (!option || option.disabled) return;
    onClose();
    onSelect(option.key);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return; // the keys belong to the input method
    const go = (to: number) => {
      e.preventDefault();
      const next = (to + on.length) % on.length;
      const option = on[next];
      if (option === undefined) return;
      setActive(next);
      document.getElementById(optionId(option))?.scrollIntoView?.({ block: 'nearest' });
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Enter') {
      e.preventDefault();
      choose(shown[index]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') onTab?.();
  };

  const row = (o: SearchOption, i: number) => (
    // the mouse picks here; the keyboard drives the list from the field (aria-activedescendant)
    <li key={o.key} id={optionId(i)} role="option" aria-selected={i === index} className="menu-item" data-option={o.key} {...(o.disabled ? { 'aria-disabled': true } : {})} {...o.data}
      onMouseDown={(e) => e.preventDefault()} onClick={() => choose(o)}>
      {o.icon ? o.ink === undefined ? <Icon of={o.icon} /> : <span className="folder-ink" data-ink={o.ink}><Icon of={o.icon} /></span> : null}
      <span className="menu-text" dir="auto" title={o.label}>{o.label}{o.hint ? <small>{o.hint}</small> : null}</span>
    </li>
  );
  return (
    <>
      <input ref={field} type="text" role="combobox" className="input" value={query} dir="auto" autoComplete="off" placeholder={placeholder}
        aria-label={label} aria-expanded={shown.length > 0} aria-controls={`${id}-list`} aria-autocomplete="list"
        {...(index >= 0 ? { 'aria-activedescendant': optionId(index) } : {})}
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(0);
        }} onKeyDown={onKeyDown} />
      <ul id={`${id}-list`} role="listbox" aria-label={label} {...(groups.some((g) => g) ? { 'data-grouped': '' } : {})}>
        {groups.map((g, n) => {
          const rows = shown.flatMap((o, i) => (o.group?.label === g?.label ? [row(o, i)] : []));
          return !g ? rows : rows.length === 0 ? null : (
            <li key={`group:${g.label}`} role="group" aria-labelledby={`${id}-group-${n}`} {...(g.line ? { 'data-line': '' } : {})}>
              <p id={`${id}-group-${n}`} className="menu-group">{g.label}</p>
              <ul role="none">{rows}</ul>
            </li>
          );
        })}
      </ul>
      {shown.length === 0 ? <p className="menu-empty" role="status">{empty}</p> : null}
    </>
  );
}
