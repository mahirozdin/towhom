// SPDX-License-Identifier: AGPL-3.0-only
// Command palette dialog (P12.03, UX-06; matching in palette.ts). A modal dialog with one combobox: typing narrows
// the list, ArrowUp/ArrowDown (Home/End) move the active entry (aria-activedescendant, the focus stays in the field),
// Enter or a click runs it and closes, Escape closes; Tab stays inside the dialog (P17.07). Focus returns to where it
// was when the palette opened. Each
// entry shows its shortcut as the platform writes it.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { trapTab } from '../../design/focusTrap';
import { useT } from '../../i18n/I18nProvider';
import { type PaletteCommand, filterCommands } from './palette';
import { type Bindings, type KeyPlatform, formatChord } from './shortcuts';

export interface CommandPaletteProps {
  commands: readonly PaletteCommand[];
  bindings: Bindings;
  keys: KeyPlatform;
  onClose(): void;
}

export function CommandPalette({ commands, bindings, keys, onClose }: CommandPaletteProps) {
  const t = useT();
  const id = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => filterCommands(commands, query), [commands, query]);
  const index = shown.length === 0 ? -1 : Math.min(active, shown.length - 1);

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  const run = (c: PaletteCommand) => {
    onClose();
    c.run();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const move = (to: number) => {
      e.preventDefault();
      if (shown.length > 0) setActive((to + shown.length) % shown.length);
    };
    if (e.key === 'ArrowDown') move(index + 1);
    else if (e.key === 'ArrowUp') move(index - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(shown.length - 1);
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const c = shown[index];
      if (c) run(c);
    }
  };
  const optionId = (i: number) => `${id}-opt-${i}`;

  return (
    <div className="command-palette-backdrop" data-palette="open" onClick={(e) => e.target === e.currentTarget && onClose()}
      style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '12vh' }}>
      <div className="command-palette" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}
        onKeyDown={(e) => trapTab(e, e.currentTarget)}
        style={{ width: 'min(36rem, 92vw)', background: 'var(--color-surface, Canvas)', color: 'var(--color-text, CanvasText)' }}>
        <h2 id={`${id}-title`} className="command-palette-title">{t('commands.palette.title')}</h2>
        <input ref={input} type="text" role="combobox" className="command-palette-input" value={query} dir="auto"
          aria-label={t('commands.palette.input')} placeholder={t('commands.palette.placeholder')} autoComplete="off"
          aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
          {...(index >= 0 ? { 'aria-activedescendant': optionId(index) } : {})}
          onChange={(e) => {
            setQuery(e.currentTarget.value);
            setActive(0);
          }} onKeyDown={onKey} />
        <ul id={`${id}-list`} role="listbox" aria-label={t('commands.palette.results')} className="command-palette-list"
          style={{ listStyle: 'none', margin: 0, padding: 0, maxHeight: '50vh', overflowY: 'auto' }}>
          {shown.map((c, i) => {
            const chord = c.command ? bindings[c.command] : null;
            return (
              // the mouse picks an option here; the keyboard drives the list from the combobox (aria-activedescendant)
              <li key={c.key} id={optionId(i)} role="option" aria-selected={i === index} data-command={c.key}
                className="command-palette-option" onMouseMove={() => i !== index && setActive(i)} onClick={() => run(c)}>
                <span className="command-palette-label" dir="auto">{c.label}</span>
                {chord ? <kbd className="command-palette-keys" aria-label={t('commands.palette.shortcut', { keys: formatChord(chord, keys) })}>{formatChord(chord, keys)}</kbd> : null}
              </li>
            );
          })}
        </ul>
        {shown.length === 0 ? <p className="command-palette-empty" role="status">{t('commands.palette.empty')}</p> : null}
      </div>
    </div>
  );
}
