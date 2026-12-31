// SPDX-License-Identifier: AGPL-3.0-only
// A menu under (or over) its button, on the other side when it fits only there, and never higher than its room (`room.ts`). The caller
// holds `open` and puts button and menu into one `.menu-layer`.
import { type KeyboardEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { foldText } from '../../i18n/match';
import { useBack } from '../back';
import { Icon, type IconShape } from '../Icon';
import { check } from '../icons/entry';
import { useFocusReturn, usePressOutside } from './layer';
import { placePanel } from './room';

export interface MenuItem {
  key: string;
  label: string;
  /** A second, smaller line. */
  hint?: string;
  /** A value at the end of the line, such as the time a choice stands for. */
  detail?: string;
  /** What a screen reader says in place of `detail`. */
  spokenDetail?: string;
  icon?: IconShape;
  /** The colour of the icon: 1 to 6 is an account colour, 0 none. */
  ink?: number;
  /** The shortcut that does the same, as text. */
  keys?: string;
  /** Present = one choice of a group; true = the chosen one. */
  checked?: boolean;
  /** Present = the item switches something on and off; true = it is on. */
  toggled?: boolean;
  disabled?: boolean;
  /** It takes something away. */
  danger?: boolean;
  /** Hooks for tests, on the item. */
  data?: Readonly<Record<`data-${string}`, string>>;
  onSelect(): void;
}
export type MenuEntry = MenuItem | 'separator';

/** Where the menu stands while there is room: from the start or the end of its button, below or above it. */
export type MenuPlacement = 'start' | 'end' | 'up' | 'up-end';
export const placementClass = (p: MenuPlacement): string => ({ start: '', end: ' menu-end', up: ' menu-up', 'up-end': ' menu-up menu-end' })[p];

export interface MenuProps {
  open: boolean;
  /** Escape, Back, Tab, a press outside, or a choice (then before its `onSelect`). */
  onClose(): void;
  /** The button that opened it: it gets the focus back. */
  opener: RefObject<HTMLElement | null>;
  label: string;
  entries: readonly MenuEntry[];
  placement?: MenuPlacement;
  /** A line over the entries, when the button does not say what they are for. */
  caption?: string | undefined;
  /** A line under the entries: what the menu does not offer, and why. */
  note?: string | undefined;
  /** Hooks for tests, on the menu. */
  data?: Readonly<Record<`data-${string}`, string>>;
}

export function Menu({ open, ...panel }: MenuProps) {
  return open ? <MenuPanel {...panel} /> : null;
}

/** Firefox does not scroll to a part that is in view already but cut. */
function focusWhole(item: HTMLElement | undefined): void {
  item?.focus();
  item?.scrollIntoView?.({ block: 'nearest' });
}

function MenuPanel({ onClose, opener, label, entries, placement = 'start', caption, note, data }: Omit<MenuProps, 'open'>) {
  const panel = useRef<HTMLDivElement>(null);
  const items = () => [...(panel.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
  useFocusReturn(panel, opener);
  usePressOutside(panel, opener, onClose);
  useBack(true, onClose);
  const up = placement === 'up' || placement === 'up-end';
  const place = useCallback(() => {
    if (panel.current && opener.current) placePanel(panel.current, opener.current, up);
  }, [opener, up]);
  // before the focus goes in, and again whenever the button or the entries may have changed
  useLayoutEffect(place);
  useEffect(() => {
    const again = (e: Event) => {
      if (!(e.target instanceof Node) || !panel.current?.contains(e.target)) place();
    };
    addEventListener('resize', again);
    document.addEventListener('scroll', again, true);
    return () => {
      removeEventListener('resize', again);
      document.removeEventListener('scroll', again, true);
    };
  }, [place]);
  useLayoutEffect(() => {
    const first = panel.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)');
    (first ?? panel.current)?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const go = (to: number) => {
      e.preventDefault();
      focusWhole(all[(to + all.length) % all.length]);
    };
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') {
      // the browser goes on from the button
      opener.current?.focus();
      onClose();
    } else if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(-1);
    else if ([...e.key].length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const letter = foldText(e.key);
      const next = [...all.slice(at + 1), ...all.slice(0, at + 1)].find((x) => foldText(x.dataset['label'] ?? '').startsWith(letter));
      if (letter !== '') focusWhole(next);
    }
  };

  return (
    <div ref={panel} className={`menu${placementClass(placement)}`} role="menu" aria-label={label} tabIndex={-1} data-menu-open="" {...data} onKeyDown={onKeyDown}>
      {caption ? <div role="presentation" className="menu-caption">{caption}</div> : null}
      {entries.map((entry, i) => (entry === 'separator' ? <div key={`separator-${i}`} role="separator" className="menu-separator" /> : (
        <button key={entry.key} type="button" tabIndex={-1} className="menu-item" data-menu-item={entry.key} data-label={entry.label} disabled={entry.disabled} {...(entry.danger ? { 'data-danger': '' } : {})} {...entry.data}
          {...(entry.checked !== undefined ? { role: 'menuitemradio', 'aria-checked': entry.checked }
            : entry.toggled !== undefined ? { role: 'menuitemcheckbox', 'aria-checked': entry.toggled } : { role: 'menuitem' })}
          onClick={() => {
            onClose();
            entry.onSelect();
          }}>
          {!entry.icon ? null : entry.ink === undefined ? <Icon of={entry.icon} /> : <span className="folder-ink" data-ink={entry.ink}><Icon of={entry.icon} /></span>}
          <span className="menu-text">{entry.label}{entry.hint ? <small>{entry.hint}</small> : null}</span>
          {entry.detail || entry.keys || entry.checked || entry.toggled ? <span className="spacer" /> : null}
          {entry.detail ? <span className="menu-detail" aria-hidden={entry.spokenDetail !== undefined}> {entry.detail}</span> : null}
          {entry.spokenDetail === undefined ? null : <>{' '}<span className="visually-hidden">{entry.spokenDetail}</span></>}
          {entry.keys ? <kbd>{entry.keys}</kbd> : null}
          {entry.checked || entry.toggled ? <Icon of={check} /> : null}
        </button>
      )))}
      {note ? <div role="presentation" className="menu-caption menu-note">{note}</div> : null}
    </div>
  );
}
