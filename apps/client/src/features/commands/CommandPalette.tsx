// SPDX-License-Identifier: AGPL-3.0-only
// Command palette dialog (P12.03, UX-06; matching in palette.ts). A modal dialog with one combobox: typing narrows
// the list, ArrowUp/ArrowDown (Home/End) move the active entry (aria-activedescendant, the focus stays in the field),
// Enter or a click runs it and closes, Escape closes; Tab stays inside the dialog (P17.07). Focus returns to where it
// was when the palette opened. Each entry shows its shortcut as the platform writes it.
// P22.02: the entries stand in groups inside the one listbox, the group with the best match first. A text that is no
// command can be searched in the mail (`onSearch`).
import { type KeyboardEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IconButton } from '../../design/controls/IconButton';
import { useFocusReturn } from '../../design/controls/layer';
import { useBack } from '../../design/back';
import { trapTab } from '../../design/focusTrap';
import { Icon, type IconShape } from '../../design/Icon';
import { x } from '../../design/icons/entry';
import {
  alarmClock, archive, filePen, folderInput, forward, funnel, inbox, list, mail, mailOpen, plus, reply, replyAll, search, send, settings, squarePen, star, trash2,
} from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import { type PaletteCommand, type PaletteGroup, filterCommands, groupCommands } from './palette';
import { type Bindings, type CommandId, type KeyPlatform, formatChord } from './shortcuts';

const ICON: Partial<Record<CommandId, IconShape>> = {
  'compose.new': squarePen, 'compose.send': send, 'search.focus': search, 'mail.archive': archive, 'mail.trash': trash2, 'mail.move': folderInput, 'folders.makePermanent': funnel, 'folders.new': plus,
  'mail.reply': reply, 'mail.replyAll': replyAll, 'mail.forward': forward, 'mail.star': star, 'mail.markRead': mailOpen, 'mail.snooze': alarmClock,
  'nav.primary': inbox, 'nav.all': mail, 'nav.drafts': filePen, 'settings.open': settings,
};

export interface CommandPaletteProps {
  commands: readonly PaletteCommand[];
  bindings: Bindings;
  keys: KeyPlatform;
  onClose(): void;
  /** Searches the mail for the text; null = nothing to search for in it. Omitted = no search here. */
  onSearch?: ((text: string) => (() => void) | null) | undefined;
}

export function CommandPalette({ commands, bindings, keys, onClose, onSearch }: CommandPaletteProps) {
  const t = useT();
  const id = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupCommands(filterCommands(commands, query), query.trim() !== ''), [commands, query]);
  const text = query.trim();
  const none = groups.length === 0;
  const searchMail = none && text !== '' ? onSearch?.(text) ?? null : null;
  const shown: readonly PaletteCommand[] = searchMail
    ? [{ key: 'search-for', label: t('commands.palette.searchFor', { text }), run: searchMail }] : groups.flatMap((g) => g.commands);
  const index = shown.length === 0 ? -1 : Math.min(active, shown.length - 1);
  useFocusReturn(panel);
  useBack(true, onClose);
  useLayoutEffect(() => input.current?.focus(), []);

  const run = (c: PaletteCommand) => {
    onClose();
    c.run();
  };
  const optionId = (i: number) => `${id}-opt-${i}`;
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const move = (to: number) => {
      e.preventDefault();
      if (shown.length === 0) return;
      const next = (to + shown.length) % shown.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
    };
    if (e.key === 'ArrowDown') move(index + 1);
    else if (e.key === 'ArrowUp') move(index - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(shown.length - 1);
    else if (e.key === 'Enter') {
      e.preventDefault();
      const c = shown[index];
      if (c) run(c);
    }
  };
  const option = (c: PaletteCommand, icon: IconShape | undefined) => {
    const i = shown.indexOf(c);
    const chord = c.command ? bindings[c.command] : null;
    return (
      // the mouse picks an option here; the keyboard drives the list from the combobox (aria-activedescendant)
      <li key={c.key} id={optionId(i)} role="option" aria-selected={i === index} data-command={c.key}
        className="command-palette-option" onMouseMove={() => i !== index && setActive(i)} onClick={() => run(c)}>
        {icon ? <Icon of={icon} /> : null}
        <span className="command-palette-label" dir="auto">{c.label}</span>
        {chord ? <kbd aria-label={t('commands.palette.shortcut', { keys: formatChord(chord, keys) })}>{formatChord(chord, keys)}</kbd> : null}
      </li>
    );
  };
  const groupId = (g: PaletteGroup) => `${id}-${g}`;

  return (
    <div className="command-palette-backdrop" data-palette="open" onMouseDown={(e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault(); // the focus goes back to where it was
      onClose();
    }}>
      <div ref={panel} className="command-palette" role="dialog" aria-modal="true" aria-label={t('commands.palette.title')} onKeyDown={(e) => {
        if (trapTab(e, e.currentTarget) || e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}>
        <div className="command-palette-input">
          <Icon of={search} />
          <input ref={input} type="text" role="combobox" value={query} dir="auto"
            aria-label={t('commands.palette.input')} placeholder={t('commands.palette.placeholder')} autoComplete="off"
            aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
            {...(index >= 0 ? { 'aria-activedescendant': optionId(index) } : {})}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setActive(0);
            }} onKeyDown={onKey} />
          <IconButton icon={x} data-action="palette-close" label={t('commands.shortcuts.close')} tooltip="end" onClick={onClose} />
        </div>
        {none ? <p className="command-palette-empty" role="status">{t('commands.palette.empty')}</p> : null}
        <ul id={`${id}-list`} role="listbox" aria-label={t('commands.palette.results')} className="command-palette-list">
          {searchMail ? shown.map((c) => option(c, search)) : groups.map((g) => (
            <li key={g.group} role="group" aria-labelledby={groupId(g.group)}>
              <div id={groupId(g.group)} className="command-palette-group">{t(`commands.group.${g.group}`)}</div>
              <ul role="presentation">{g.commands.map((c) => option(c, c.icon ?? (c.command && ICON[c.command]) ?? list))}</ul>
            </li>
          ))}
        </ul>
        <p className="command-palette-foot" aria-hidden="true">
          <kbd>{formatChord('ArrowUp', keys)}</kbd><kbd>{formatChord('ArrowDown', keys)}</kbd><span>{t('commands.palette.move')}</span><kbd>{formatChord('Enter', keys)}</kbd><span>{t('commands.palette.run')}</span><kbd>{formatChord('Escape', keys)}</kbd><span>{t('commands.palette.close')}</span>
        </p>
      </div>
    </div>
  );
}
