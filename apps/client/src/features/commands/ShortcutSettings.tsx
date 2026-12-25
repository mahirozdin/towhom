// SPDX-License-Identifier: AGPL-3.0-only
// Shortcut remapping (P12.03, UX-06; rules in shortcuts.ts). A dialog listing every command with its shortcut:
// "Change" records the next chord (Escape cancels), which is checked against the other bindings and the shortcuts
// the browser/OS keeps before it is saved; a refused chord says why and which command holds it. "Remove" leaves a
// command without a shortcut (it stays in the palette), "Restore default" and "Restore all defaults" undo remaps.
// Every change is handed to `onChange` with the full bindings; the workspace stores the remaps on the device.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { trapTab } from '../../design/focusTrap';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import {
  type BindingCheck, type Bindings, aliasOf, COMMAND_IDS, type CommandId, DEFAULT_BINDINGS, type ShortcutEnv, checkBinding, chordFromEvent,
  formatChord, isSingleKey,
} from './shortcuts';

export const COMMAND_LABEL: Readonly<Record<CommandId, MessageKey>> = {
  'palette.open': 'commands.cmd.paletteOpen',
  'compose.new': 'commands.cmd.composeNew',
  'compose.send': 'mail.compose.send',
  'search.focus': 'commands.cmd.searchFocus',
  'mail.archive': 'commands.cmd.archive',
  'mail.trash': 'mail.actions.trash',
  'mail.reply': 'mail.compose.reply',
  'mail.replyAll': 'mail.compose.replyAll',
  'mail.forward': 'mail.compose.forward',
  'mail.star': 'commands.cmd.star',
  'mail.select': 'commands.cmd.select',
  'mail.markRead': 'mail.actions.read',
  'mail.markUnread': 'mail.actions.unread',
  'mail.undo': 'commands.cmd.undo',
  'mail.toggleRead': 'commands.cmd.toggleRead',
  'mail.snooze': 'commands.cmd.snooze',
  'nav.next': 'commands.cmd.next',
  'nav.previous': 'commands.cmd.previous',
  'nav.open': 'commands.cmd.open',
  'nav.back': 'commands.cmd.back',
  'nav.important': 'commands.cmd.important',
  'nav.review': 'commands.cmd.review',
  'nav.all': 'commands.cmd.all',
  'filter.allAccounts': 'commands.cmd.allAccounts',
  'shortcuts.open': 'commands.cmd.shortcuts',
};

export interface ShortcutSettingsProps {
  bindings: Bindings;
  env: ShortcutEnv;
  /** Commands that do not exist here: not listed, and their keys can be taken. */
  absent?: readonly CommandId[];
  onChange(next: Bindings): void;
  onClose(): void;
}

type Status = { kind: 'saved'; command: CommandId; chord: string | null } | { kind: 'refused'; check: Exclude<BindingCheck, { ok: true }>; chord: string | null };

export function ShortcutSettings({ bindings, env, absent = [], onChange, onClose }: ShortcutSettingsProps) {
  const t = useT();
  const id = useId();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  const keys = env.keys;
  const shown = (chord: string | null) => (chord === null ? t('commands.shortcuts.none') : formatChord(chord, keys));
  const label = (c: CommandId) => t(COMMAND_LABEL[c]);
  const check = (c: CommandId, chord: string | null) =>
    checkBinding({ ...bindings, ...Object.fromEntries(absent.map((a) => [a, null])) }, c, chord, env);

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    first.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  const set = (command: CommandId, chord: string | null) => {
    onChange({ ...bindings, [command]: chord });
    setStatus({ kind: 'saved', command, chord });
  };
  const record = (command: CommandId, e: KeyboardEvent<HTMLButtonElement>) => {
    // Tab leaves the recording button through the dialog's focus trap (P17.07); every other key is the recording
    // button's: nothing reaches the workspace shortcuts or the dialog
    if (e.key === 'Tab') return;
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') {
      setRecording(null);
      return;
    }
    const chord = chordFromEvent(e, keys);
    if (chord === null && ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return; // still holding modifiers
    const result = check(command, chord);
    setRecording(null);
    if (result.ok) set(command, chord);
    else setStatus({ kind: 'refused', check: result, chord });
  };
  const onDialogKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (trapTab(e, e.currentTarget)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  const statusText = (s: Status): string => {
    if (s.kind === 'saved') {
      return s.chord === null ? t('commands.shortcuts.removed', { command: label(s.command) })
        : t('commands.shortcuts.saved', { command: label(s.command), keys: shown(s.chord) });
    }
    const keysText = s.chord === null ? '' : formatChord(s.chord, keys);
    if (s.check.reason === 'reserved') return t('commands.shortcuts.error.reserved', { keys: keysText });
    if (s.check.reason === 'conflict') return t('commands.shortcuts.error.conflict', { keys: keysText, command: label(s.check.with) });
    return t('commands.shortcuts.error.invalid');
  };

  return (
    <div className="shortcut-settings-backdrop" data-shortcuts="open"
      style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '8vh' }}>
      {/* Escape anywhere in the dialog closes it (a recording button handles its own keys first) */}
      <div className="shortcut-settings" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} onKeyDown={onDialogKey}
        style={{ width: 'min(40rem, 94vw)', maxHeight: '84vh', overflowY: 'auto', background: 'var(--color-surface, Canvas)', color: 'var(--color-text, CanvasText)' }}>
        <h2 id={`${id}-title`}>{t('commands.shortcuts.title')}</h2>
        <p className="shortcut-settings-hint">{t('commands.shortcuts.hint')}</p>
        <table className="shortcut-settings-table">
          <thead>
            <tr>
              <th scope="col">{t('commands.shortcuts.command')}</th>
              <th scope="col">{t('commands.shortcuts.keys')}</th>
              <th scope="col"><span className="visually-hidden">{t('commands.shortcuts.actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {COMMAND_IDS.filter((c) => !absent.includes(c)).map((c, i) => {
              const chord = bindings[c];
              const alias = aliasOf(bindings, c);
              const isDefault = chord === DEFAULT_BINDINGS[c];
              return (
                <tr key={c} data-shortcut={c} data-keys={chord ?? ''}>
                  <th scope="row">{label(c)}</th>
                  <td>
                    {recording === c ? (
                      <span role="status">{t('commands.shortcuts.recording')}</span>
                    ) : (
                      <>
                        <kbd className="shortcut-keys" data-single={chord !== null && isSingleKey(chord)}>{shown(chord)}</kbd>
                        {alias ? <>{' '}<kbd className="shortcut-keys" data-alias={alias}>{shown(alias)}</kbd></> : null}
                      </>
                    )}
                  </td>
                  <td>
                    <button type="button" data-action="record" ref={i === 0 ? first : undefined} aria-pressed={recording === c}
                      aria-label={t('commands.shortcuts.change', { command: label(c) })}
                      onClick={() => {
                        setStatus(null);
                        setRecording(recording === c ? null : c);
                      }}
                      onKeyDown={(e) => recording === c && record(c, e)} onBlur={() => recording === c && setRecording(null)}>
                      {t('commands.shortcuts.changeShort')}
                    </button>
                    {/* the palette keeps a shortcut: it is the keyboard way to every other command, this dialog included */}
                    {chord !== null && c !== 'palette.open' ? (
                      <button type="button" data-action="remove" aria-label={t('commands.shortcuts.remove', { command: label(c) })}
                        onClick={() => set(c, null)}>{t('commands.shortcuts.removeShort')}</button>
                    ) : null}
                    {!isDefault ? (
                      <button type="button" data-action="reset" aria-label={t('commands.shortcuts.reset', { command: label(c) })}
                        onClick={() => {
                          const d = DEFAULT_BINDINGS[c];
                          const result = d === null ? ({ ok: true } as const) : check(c, d);
                          if (result.ok) set(c, d);
                          else setStatus({ kind: 'refused', check: result, chord: d });
                        }}>{t('commands.shortcuts.resetShort')}</button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="shortcut-settings-status" role="status" aria-live="polite" data-status={status?.kind ?? 'none'}>{status ? statusText(status) : ''}</p>
        <button type="button" data-action="reset-all" onClick={() => {
          onChange({ ...DEFAULT_BINDINGS });
          setStatus(null);
        }}>{t('commands.shortcuts.resetAll')}</button>
        <button type="button" data-action="close" onClick={onClose}>{t('commands.shortcuts.close')}</button>
      </div>
    </div>
  );
}
